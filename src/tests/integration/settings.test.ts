import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { AuthError } from "@/lib/auth/errors";
import { permissions } from "@/lib/auth/permissions";
import { digest, seal } from "@/lib/crypto";
import { getEnterprise } from "@/lib/settings/enterprise";
import { saveGeneralSettings } from "@/lib/settings/general";
import { issueScimToken, revokeScimToken } from "@/lib/settings/sign-in";
import { GET as listScimUsers } from "@/app/scim/v2/Users/route";
import { closeDatabase, uniqueName } from "./support/database";
import { enrollTotp, totpCode, wrongTotpCode } from "./support/factors";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const authError = (code: string) => (err: unknown) => err instanceof AuthError && err.code === code;

async function identityProvider() {
  const slug = uniqueName("idp").slice(0, 40).replace(/-+$/, "");
  return db.orm.public.IdentityProvider.create({
    slug,
    name: slug,
    issuer: `https://${slug}.idp.example.test`,
    clientId: "hub-client",
    clientSecret: seal("provider-secret"),
    roleMappings: [],
    domains: [],
  });
}

async function storedScimHash(id: string) {
  return (await db.orm.public.IdentityProvider.where({ id }).select("scimTokenHash").firstOrThrow()).scimTokenHash;
}

async function scimStatus(token: string) {
  const res = await listScimUsers(new Request("http://hub.local/scim/v2/Users?count=1", { headers: { authorization: `Bearer ${token}` } }));
  return res.status;
}

test("SCIM tokens need settings:manage, every permission, and a step-up code", async () => {
  const data = new TestData();
  const restore = await preserveSetting("scim_token_hash");
  const provider = await identityProvider();
  const id = provider.id;
  try {
    const reader = sessionOf(await data.user(), { permissions: ["settings:read"] });
    const settingsOnly = sessionOf(await data.user(), { permissions: ["settings:read", "settings:manage"] });
    const adminUser = await data.user();
    const { secret } = await enrollTotp(adminUser.id);
    const admin = sessionOf(adminUser, { permissions: [...permissions] });

    await assert.rejects(
      runAsPrincipal(reader, () => issueScimToken({ id, code: "123456" })),
      authError("FORBIDDEN"),
    );
    await assert.rejects(
      runAsPrincipal(settingsOnly, () => issueScimToken({ id, code: "123456" })),
      authError("INVALID_SCOPE"),
    );
    await assert.rejects(
      runAsPrincipal(admin, async () => issueScimToken({ id, code: await wrongTotpCode(secret) })),
      authError("INVALID_SECOND_FACTOR"),
    );
    assert.equal(await storedScimHash(id), null);

    const { scimToken } = await runAsPrincipal(admin, async () => issueScimToken({ id, code: await totpCode(secret) }));
    assert.equal(await storedScimHash(id), digest(scimToken));
    assert.equal(await scimStatus(scimToken), 200);

    await assert.rejects(
      runAsPrincipal(admin, async () => revokeScimToken({ id, code: await wrongTotpCode(secret) })),
      authError("INVALID_SECOND_FACTOR"),
    );
    assert.equal(await scimStatus(scimToken), 200);
    await runAsPrincipal(admin, async () => revokeScimToken({ id, code: await totpCode(secret, 1) }));
    assert.equal(await storedScimHash(id), null);
    assert.equal(await scimStatus(scimToken), 401);
  } finally {
    await db.orm.public.IdentityProvider.where({ id }).deleteAndCount();
    await restore();
    await data.cleanup();
  }
});

test("general settings are validated and need settings:manage", async () => {
  const data = new TestData();
  const restore = await preserveSetting("enterprise");
  try {
    const before = await db.orm.public.Setting.where({ key: "enterprise" }).first();
    const reader = sessionOf(await data.user(), { permissions: ["settings:read"] });
    const admin = sessionOf(await data.user(), { permissions: ["settings:read", "settings:manage"] });
    await assert.rejects(
      runAsPrincipal(reader, () => saveGeneralSettings({})),
      authError("FORBIDDEN"),
    );
    await assert.rejects(
      runAsPrincipal(admin, () => saveGeneralSettings({ registration_enabled: "yes" })),
      (err: unknown) => err instanceof Error && err.message === "VALIDATION",
    );
    assert.deepEqual(await db.orm.public.Setting.where({ key: "enterprise" }).first(), before);
  } finally {
    await restore();
    await data.cleanup();
  }
});

test("a protocol choice stored by an earlier release loads, is ignored, and is dropped on save", async () => {
  const data = new TestData();
  const restore = await preserveSetting("enterprise");
  try {
    const stale = JSON.stringify({ registration_enabled: true, update_check: false, outbound_protocol: "http2" });
    await db.orm.public.Setting.upsert({
      create: { key: "enterprise", value: stale },
      update: { value: stale },
      conflictOn: { key: "enterprise" },
    });
    const enterprise = await getEnterprise();
    assert.equal("outbound_protocol" in enterprise, false);
    assert.equal(enterprise.registration_enabled, true);
    assert.equal(enterprise.update_check, false);
    const admin = sessionOf(await data.user(), { permissions: ["settings:read", "settings:manage"] });
    const view = await runAsPrincipal(admin, () =>
      saveGeneralSettings({ registration_enabled: true, update_check: false, outbound_protocol: "http2" }),
    );
    assert.deepEqual(view.settings, { registration_enabled: true, update_check: false });
    const stored = JSON.parse((await db.orm.public.Setting.where({ key: "enterprise" }).firstOrThrow()).value) as Record<string, unknown>;
    assert.equal("outbound_protocol" in stored, false);
    assert.equal(stored.update_check, false);
  } finally {
    await restore();
    await data.cleanup();
  }
});
