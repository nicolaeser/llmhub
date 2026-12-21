import "./support/oidc-env";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, afterAll, beforeAll } from "bun:test";
import db from "@/lib/db/prisma";
import { templateRoleId } from "@/lib/auth/roles";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { POST as passwordRoute } from "@/app/api/app/v1/auth/password/route";
import { POST as secondFactorRoute } from "@/app/api/app/v1/auth/second-factor/route";
import { GET as settingsGet, PUT as settingsPut } from "@/app/api/app/v1/settings/mobile-app/route";
import { appCall as call, appSignIn } from "./support/app-api";
import { closeDatabase } from "./support/database";
import { documentationAddress, enrollTotp, givePassword, totpCode } from "./support/factors";
import { preserveSetting, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

let restoreEnterprise: () => Promise<void>;

beforeAll(async () => {
  await ensureSystemCatalog();
  restoreEnterprise = await preserveSetting("enterprise");
});

afterAll(async () => {
  await restoreEnterprise();
  await closeDatabase();
});

test("mobile app settings: sealed Expo token, role policy at sign-in, and access off ends every app session", async () => {
  const data = new TestData();
  try {
    const owner = await data.user({ isOwner: true });
    const ownerPassword = await givePassword(owner.id);
    const { secret: ownerSecret } = await enrollTotp(owner.id);
    const token = await appSignIn(owner.email, ownerPassword, ownerSecret);
    const viewer = await templateRoleId("viewer");
    const base = {
      enabled: true,
      push: true,
      backgroundVerification: false,
      allowedRoleIds: [viewer],
      pushDetail: "minimal",
      requireAppLock: true,
      lockAfterSeconds: 600,
      expoAccessToken: "expo-token-not-real",
    };
    const saved = await call(settingsPut, { method: "PUT", token, body: base });
    assert.equal(saved.status, 200);
    assert.equal(saved.data?.expoAccessTokenSet, true);
    assert.equal(JSON.stringify(saved.data).includes("expo-token-not-real"), false);
    const stored = await db.orm.public.Setting.where({ key: "enterprise" }).firstOrThrow();
    assert.equal(stored.value.includes("expo-token-not-real"), false, "the Expo token is stored sealed");
    const read = await call(settingsGet, { token });
    assert.deepEqual(
      [read.data?.pushDetail, read.data?.lockAfterSeconds, read.data?.allowedRoleIds],
      ["minimal", 600, [viewer]],
    );

    const operator = await data.user();
    await db.orm.public.User.where({ id: operator.id }).update({ roleId: await templateRoleId("operator") });
    const password = await givePassword(operator.id);
    const { secret } = await enrollTotp(operator.id);
    setRequestHeaders({ "x-forwarded-for": documentationAddress() });
    const step = await call(passwordRoute, { method: "POST", body: { email: operator.email, password } });
    const refused = await call(secondFactorRoute, {
      method: "POST",
      body: {
        challengeToken: step.data?.challengeToken,
        method: "totp",
        code: await totpCode(secret),
        device: { name: "Integration phone", platform: "ios", installationId: randomUUID(), appVersion: "1.0.0" },
      },
    });
    assert.deepEqual([refused.status, refused.code], [403, "APP_NOT_ALLOWED"]);
    assert.equal(
      (await db.orm.public.Session.where({ userId: operator.id, kind: "app" }).aggregate((a) => ({ total: a.count() }))).total,
      0,
    );

    const off = await call(settingsPut, { method: "PUT", token, body: { ...base, enabled: false } });
    assert.equal(off.status, 200);
    assert.equal(
      (await db.orm.public.Session.where({ kind: "app" }).aggregate((a) => ({ total: a.count() }))).total,
      0,
    );
    const audit = await db.orm.public.GatewayAuditLog.where({ actor: owner.id, action: "settings.mobile_app" })
      .orderBy((row) => row.createdAt.desc())
      .firstOrThrow();
    assert.match(audit.afterJson, /"app_sessions_ended":[1-9]/);
    assert.equal(audit.afterJson.includes("expo-token-not-real"), false);
  } finally {
    await data.cleanup();
  }
});
