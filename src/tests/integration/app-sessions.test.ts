import "./support/oidc-env";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, afterAll, beforeAll } from "bun:test";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { SESSION_COOKIE, SESSION_IDLE_TTL_MS, signSessionToken } from "@/lib/auth/cookie";
import { purgeAuthRecords } from "@/lib/auth/cleanup";
import { APP_SESSION_IDLE_TTL_MS } from "@/lib/auth/session-kind";
import { authenticateAppSession, getSession, SSO_RECHECK } from "@/lib/auth/session";
import { appSignIn } from "@/lib/auth/sign-in-transport";
import { digest, randomToken } from "@/lib/crypto";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";
import type { AppDevice } from "@/types/auth";

const DAY_MS = 86_400_000;
let restoreEnterprise: () => Promise<void>;

beforeAll(async () => {
  restoreEnterprise = await preserveSetting("enterprise");
  await ensureSystemCatalog();
});

afterAll(async () => {
  await restoreEnterprise();
  await closeDatabase();
});

function device(installationId: string = randomUUID()): AppDevice {
  return { name: "Integration phone", platform: "ios", installationId, appVersion: "1.0.0" };
}

function bearer(token: string) {
  return new Request("http://hub.local/api/app/v1/session", { headers: { authorization: `Bearer ${token}` } });
}

async function appSession(userId: string, installationId?: string) {
  setRequestHeaders({ "x-forwarded-for": "203.0.113.7", "user-agent": "llmhub-app/1.0.0 (ios)" });
  const transport = appSignIn({ device: device(installationId) });
  await transport.startSession(userId, "TOTP");
  const granted = transport.session();
  assert.ok(granted);
  return granted;
}

async function storedRow(
  userId: string,
  data: {
    kind: string;
    token?: string;
    secondFactor?: string;
    lastActive?: Date;
    createdAt?: Date;
    workspaceOrgId?: string;
  },
) {
  const token = data.token ?? `lhapp_${randomToken()}`;
  await db.orm.public.Session.create({
    userId,
    kind: data.kind,
    tokenHash: digest(token),
    secondFactor: data.secondFactor ?? "TOTP",
    expiresAt: new Date(Date.now() + 60 * DAY_MS),
    ...(data.lastActive ? { lastActive: data.lastActive } : {}),
    ...(data.createdAt ? { createdAt: data.createdAt } : {}),
    ...(data.workspaceOrgId ? { workspaceOrgId: data.workspaceOrgId } : {}),
  });
  return token;
}

test("an app session stores only the hash of its token and records who connected", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const granted = await appSession(user.id);
    assert.match(granted.token, /^lhapp_[0-9a-f]{64}$/);
    const row = await db.orm.public.Session.where({ id: granted.id }).firstOrThrow();
    assert.equal(row.tokenHash, digest(granted.token));
    assert.equal(row.kind, "app");
    assert.equal(row.deviceName, "Integration phone");
    assert.equal(row.platform, "ios");
    assert.equal(row.ipAddress, "203.0.113.7");
    assert.equal(row.expiresAt.getTime() - row.createdAt.getTime() > 89 * DAY_MS, true);
    const events = await db.orm.public.UserSecurityEvent.where({ userId: user.id }).select("action").all();
    assert.deepEqual(
      events.map((event) => event.action),
      ["app_session.created"],
    );
    const audit = await db.orm.public.GatewayAuditLog.where({ actor: user.id, action: "app_session.create" }).all();
    assert.equal(audit.length, 1);
    assert.equal(JSON.stringify(audit).includes(granted.token), false);
    assert.equal(JSON.stringify(row).includes(granted.token), false);
    const principal = await authenticateAppSession(bearer(granted.token));
    assert.equal(principal.error, false);
    assert.equal(principal.error === false && principal.sessionKind, "app");
  } finally {
    await data.cleanup();
  }
});

test("cookie sessions and app sessions never resolve on the other entry point", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const webToken = randomToken();
    await storedRow(user.id, { kind: "app", token: webToken });
    setRequestHeaders({});
    (await cookies()).set(SESSION_COOKIE, await signSessionToken(webToken));
    assert.deepEqual(await getSession(), { error: true, message: "Unauthorized" });

    const appToken = await storedRow(user.id, { kind: "web" });
    assert.deepEqual(await authenticateAppSession(bearer(appToken)), { error: true, message: "Unauthorized" });
  } finally {
    await data.cleanup();
  }
});

test("app sessions follow their own idle limit and the purge applies the limit per kind", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const tenDays = new Date(Date.now() - 10 * DAY_MS);
    const appRecent = await storedRow(user.id, { kind: "app", lastActive: tenDays });
    const appIdle = await storedRow(user.id, {
      kind: "app",
      lastActive: new Date(Date.now() - APP_SESSION_IDLE_TTL_MS - 60_000),
    });
    const webToken = randomToken();
    await storedRow(user.id, { kind: "web", token: webToken, lastActive: tenDays });
    assert.equal((await authenticateAppSession(bearer(appRecent))).error, false);
    assert.equal((await authenticateAppSession(bearer(appIdle))).error, true);
    setRequestHeaders({});
    (await cookies()).set(SESSION_COOKIE, await signSessionToken(webToken));
    assert.equal((await getSession()).error, true);
    assert.equal(10 * DAY_MS > SESSION_IDLE_TTL_MS, true);

    await purgeAuthRecords(new Date());
    const kept = await db.orm.public.Session.where({ userId: user.id }).select("kind", "tokenHash").all();
    assert.deepEqual(kept, [{ kind: "app", tokenHash: digest(appRecent) }]);
  } finally {
    await data.cleanup();
  }
});

test("each kind keeps at most ten sessions and one installation keeps one app session", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    for (let index = 0; index < 3; index += 1) await storedRow(user.id, { kind: "web", token: randomToken() });
    for (let index = 0; index < 11; index += 1) await appSession(user.id);
    assert.equal(
      (await db.orm.public.Session.where({ userId: user.id, kind: "app" }).aggregate((a) => ({ total: a.count() }))).total,
      10,
    );
    assert.equal(
      (await db.orm.public.Session.where({ userId: user.id, kind: "web" }).aggregate((a) => ({ total: a.count() }))).total,
      3,
    );

    const installation = randomUUID();
    const first = await appSession(user.id, installation);
    const second = await appSession(user.id, installation);
    const rows = await db.orm.public.Session.where({ userId: user.id, installationId: installation }).all();
    assert.deepEqual(
      rows.map((row) => row.id),
      [second.id],
    );
    assert.equal((await authenticateAppSession(bearer(first.token))).error, true);
    assert.equal(
      (
        await db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "app_session.revoked" }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total >= 1,
      true,
    );
  } finally {
    await data.cleanup();
  }
});

test("blocked users, missing factors, local restrictions, and stale SSO sign-ins are refused", async () => {
  const data = new TestData();
  let providerId = "";
  try {
    const blocked = await data.user();
    const blockedToken = await storedRow(blocked.id, { kind: "app" });
    await db.orm.public.User.where({ id: blocked.id }).update({ blocked: true });
    assert.equal((await authenticateAppSession(bearer(blockedToken))).error, true);

    const user = await data.user();
    const noFactor = await storedRow(user.id, { kind: "app", secondFactor: "" });
    assert.equal((await authenticateAppSession(bearer(noFactor))).error, true);

    const sso = await storedRow(user.id, {
      kind: "app",
      secondFactor: "SSO",
      createdAt: new Date(Date.now() - 2 * DAY_MS),
    });
    assert.deepEqual(await authenticateAppSession(bearer(sso)), { error: true, message: SSO_RECHECK });

    const issuer = "https://id.example.test";
    const linked = await data.user();
    await db.orm.public.UserIdentity.create({ userId: linked.id, issuer, subject: uniqueName("sub") });
    const local = await storedRow(linked.id, { kind: "app" });
    assert.equal((await authenticateAppSession(bearer(local))).error, false);
    const provider = await db.orm.public.IdentityProvider.create({
      slug: uniqueName("sso").slice(0, 40).replace(/-+$/, ""),
      name: "Test IdP",
      issuer,
      clientId: "hub",
      ssoOnly: true,
      roleMappings: [],
    });
    providerId = provider.id;
    assert.equal((await authenticateAppSession(bearer(local))).error, true);
  } finally {
    if (providerId) await db.orm.public.IdentityProvider.where({ id: providerId }).deleteAndCount();
    await restoreEnterprise();
    await data.cleanup();
  }
});

test("the stored workspace applies only to the owner and only while the company exists", async () => {
  const data = new TestData();
  try {
    const org = await data.org();
    const owner = await data.user({ isOwner: true });
    const member = await data.user();
    const ownerToken = await storedRow(owner.id, { kind: "app", workspaceOrgId: org.id });
    const memberToken = await storedRow(member.id, { kind: "app", workspaceOrgId: org.id });
    const ownerPrincipal = await authenticateAppSession(bearer(ownerToken));
    const memberPrincipal = await authenticateAppSession(bearer(memberToken));
    assert.equal(ownerPrincipal.error === false && ownerPrincipal.workspaceOrgId, org.id);
    assert.equal(memberPrincipal.error === false && memberPrincipal.workspaceOrgId, null);
    await db.orm.public.Session.where({ userId: owner.id }).updateAndCount({ workspaceOrgId: "missingorg0001" });
    const stale = await authenticateAppSession(bearer(ownerToken));
    assert.equal(stale.error === false && stale.workspaceOrgId, null);
  } finally {
    await data.cleanup();
  }
});
