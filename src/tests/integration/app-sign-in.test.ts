import "./support/request-scope";
import "./support/oidc-env";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, afterAll, beforeAll } from "bun:test";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { prefixPattern } from "@/lib/db/like";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { digest } from "@/lib/crypto";
import { POST as cancelRoute } from "@/app/api/app/v1/auth/cancel/route";
import { POST as confirmRoute } from "@/app/api/app/v1/auth/enrollment/confirm/route";
import { POST as startRoute } from "@/app/api/app/v1/auth/enrollment/start/route";
import { POST as passwordChangeRoute } from "@/app/api/app/v1/auth/password-change/route";
import { POST as passwordRoute } from "@/app/api/app/v1/auth/password/route";
import { POST as secondFactorRoute } from "@/app/api/app/v1/auth/second-factor/route";
import { closeDatabase, uniqueName } from "./support/database";
import {
  documentationAddress,
  enrollTotp,
  givePassword,
  secondFactorFailures,
  totpCode,
  wrongTotpCode,
} from "./support/factors";
import { preserveSetting, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";
import { withDeferredWork } from "./support/request-scope";

type Route = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const ISSUER = "https://id.example.test";
let restoreEnterprise: () => Promise<void>;

beforeAll(async () => {
  restoreEnterprise = await preserveSetting("enterprise");
  await ensureSystemCatalog();
});

afterAll(async () => {
  await restoreEnterprise();
  await closeDatabase();
});

function device() {
  return { name: "Integration phone", platform: "android", installationId: randomUUID(), appVersion: "1.0.0" };
}

async function send(route: Route, body: unknown, ip: string) {
  setRequestHeaders({ "x-forwarded-for": ip, "user-agent": "llmhub-app/1.0.0 (android)" });
  const res = await route(
    new Request("http://hub.local/api/app/v1/auth", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(res.headers.get("set-cookie"), null);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual((await cookies()).getAll(), []);
  const json = res.status === 204 ? null : ((await res.json()) as Record<string, unknown>);
  return { status: res.status, json, data: (json?.data ?? null) as Record<string, unknown> | null };
}

async function person(data: TestData, options: { totp?: boolean; mustChangePassword?: boolean } = {}) {
  const user = await data.user();
  const password = await givePassword(user.id);
  if (options.mustChangePassword)
    await db.orm.public.User.where({ id: user.id }).update({ mustChangePassword: true });
  const factors = options.totp === false ? null : await enrollTotp(user.id);
  return { user, password, secret: factors?.secret ?? "" };
}

test("password then authenticator code returns an app session in the body and never a cookie", async () => {
  const data = new TestData();
  try {
    const { user, password, secret } = await person(data);
    const ip = documentationAddress();
    const step = await send(passwordRoute, { email: user.email, password }, ip);
    assert.equal(step.status, 200);
    assert.equal(step.data?.step, "verify");
    assert.match(String(step.data?.challengeToken), /^[0-9a-f]{64}$/);
    assert.deepEqual(step.data?.methods, ["totp", "recovery"]);
    assert.equal((await db.orm.public.Session.where({ userId: user.id }).aggregate((a) => ({ total: a.count() }))).total, 0);
    assert.equal(
      (
        await db.orm.public.LoginChallenge.where({ tokenHash: digest(String(step.data?.challengeToken)) }).aggregate((a) => ({
          total: a.count(),
        }))
      ).total,
      1,
    );

    const done = await send(
      secondFactorRoute,
      { challengeToken: step.data?.challengeToken, method: "totp", code: await totpCode(secret), device: device() },
      ip,
    );
    assert.equal(done.status, 200);
    assert.equal(done.data?.step, "done");
    assert.equal(done.data?.recoveryCodesRemaining, null);
    const session = done.data?.session as { token: string; id: string; factor: string; idleTimeoutSeconds: number };
    assert.match(session.token, /^lhapp_[0-9a-f]{64}$/);
    assert.equal(session.factor, "TOTP");
    assert.equal(session.idleTimeoutSeconds, 30 * 86_400);
    const rows = await db.orm.public.Session.where({ userId: user.id }).all();
    assert.deepEqual(
      rows.map((row) => [row.kind, row.platform, row.tokenHash]),
      [["app", "android", digest(session.token)]],
    );
    assert.equal(
      (await db.orm.public.LoginChallenge.where({ userId: user.id }).aggregate((a) => ({ total: a.count() }))).total,
      0,
    );

    const reused = await send(
      secondFactorRoute,
      { challengeToken: step.data?.challengeToken, method: "totp", code: await totpCode(secret), device: device() },
      ip,
    );
    assert.equal(reused.status, 401);
    assert.equal(reused.json?.code, "LOGIN_CHALLENGE_EXPIRED");
  } finally {
    await data.cleanup();
  }
});

test("first-time enrollment and a required password change run over the challenge token", async () => {
  const data = new TestData();
  try {
    const fresh = await person(data, { totp: false, mustChangePassword: true });
    const ip = documentationAddress();
    const enroll = await send(passwordRoute, { email: fresh.user.email, password: fresh.password }, ip);
    assert.equal(enroll.data?.step, "enroll");
    const challengeToken = enroll.data?.challengeToken;
    const started = await send(startRoute, { challengeToken }, ip);
    assert.equal(started.status, 200);
    assert.match(String(started.data?.otpauthUri), /^otpauth:\/\/totp\//);
    const confirmed = await send(
      confirmRoute,
      { challengeToken, code: await totpCode(String(started.data?.secret)), device: device() },
      ip,
    );
    assert.equal(confirmed.status, 200);
    assert.equal((confirmed.data!.recoveryCodes as string[]).length > 0, true);
    const next = confirmed.data?.next as { step: string; challengeToken: string };
    assert.equal(next.step, "password");
    assert.equal(next.challengeToken, challengeToken);
    assert.equal(
      (await db.orm.public.Session.where({ userId: fresh.user.id }).aggregate((a) => ({ total: a.count() }))).total,
      0,
    );

    const weak = await send(passwordChangeRoute, { challengeToken, password: "short", device: device() }, ip);
    assert.equal(weak.status, 422);
    assert.equal(weak.json?.code, "WEAK_PASSWORD");
    const changed = await send(
      passwordChangeRoute,
      { challengeToken, password: `New-${uniqueName("pw")}-9z`, device: device() },
      ip,
    );
    assert.equal(changed.status, 200);
    assert.equal(changed.data?.step, "done");
    const row = await db.orm.public.Session.where({ userId: fresh.user.id }).firstOrThrow();
    assert.equal(row.kind, "app");
    assert.equal(row.secondFactor, "TOTP");
  } finally {
    await data.cleanup();
  }
});

test("wrong passwords and codes still count toward the throttles and the lockout", async () => {
  const data = new TestData();
  try {
    const { user, password, secret } = await person(data);
    const ip = documentationAddress();
    const wrong = await send(passwordRoute, { email: user.email, password: `${password}x` }, ip);
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json?.code, "INVALID_CREDENTIALS");
    assert.equal(
      (
        await db.orm.public.LoginAttempt.where((row) => row.key.like(prefixPattern(`login:${digest(user.email)}`))).aggregate(
          (a) => ({ total: a.count() }),
        )
      ).total > 0,
      true,
    );

    const step = await send(passwordRoute, { email: user.email, password }, ip);
    const before = await secondFactorFailures(user.id);
    const bad = await send(
      secondFactorRoute,
      {
        challengeToken: step.data?.challengeToken,
        method: "totp",
        code: await wrongTotpCode(secret),
        device: device(),
      },
      ip,
    );
    assert.equal(bad.status, 401);
    assert.equal(bad.json?.code, "INVALID_SECOND_FACTOR");
    assert.equal(await secondFactorFailures(user.id), before + 1);

    const cancelled = await send(cancelRoute, { challengeToken: step.data?.challengeToken }, ip);
    assert.equal(cancelled.status, 204);
    assert.equal(
      (await db.orm.public.LoginChallenge.where({ userId: user.id }).aggregate((a) => ({ total: a.count() }))).total,
      0,
    );
  } finally {
    await data.cleanup();
  }
});

test("local sign-in restrictions and emergency access behave as on the web", async () => {
  const data = new TestData();
  let providerId = "";
  try {
    const linked = await person(data);
    await db.orm.public.UserIdentity.create({ userId: linked.user.id, issuer: ISSUER, subject: uniqueName("sub") });
    const emergency = await person(data);
    await db.orm.public.UserIdentity.create({
      userId: emergency.user.id,
      issuer: ISSUER,
      subject: uniqueName("sub"),
    });
    await db.orm.public.User.where({ id: emergency.user.id }).update({ emergencyAccess: true });
    const provider = await db.orm.public.IdentityProvider.create({
      slug: uniqueName("sso").slice(0, 40).replace(/-+$/, ""),
      name: "Test IdP",
      issuer: ISSUER,
      clientId: "hub",
      ssoOnly: true,
      roleMappings: [],
    });
    providerId = provider.id;

    const ip = documentationAddress();
    const refused = await send(passwordRoute, { email: linked.user.email, password: linked.password }, ip);
    assert.equal(refused.status, 403);
    assert.equal(refused.json?.code, "SSO_REQUIRED");

    const step = await send(passwordRoute, { email: emergency.user.email, password: emergency.password }, ip);
    assert.equal(step.data?.step, "verify");
    const { result: done, deferred } = await withDeferredWork(async () =>
      send(
        secondFactorRoute,
        {
          challengeToken: step.data?.challengeToken,
          method: "totp",
          code: await totpCode(emergency.secret),
          device: device(),
        },
        ip,
      ),
    );
    assert.equal(done.data?.step, "done");
    assert.equal(deferred.length, 1);
    const events = await db.orm.public.UserSecurityEvent.where({ userId: emergency.user.id })
      .select("action")
      .orderBy((row) => row.createdAt.asc())
      .all();
    assert.deepEqual(events.map((event) => event.action).sort(), ["app_session.created", "emergency_access.sign_in"]);
  } finally {
    if (providerId) await db.orm.public.IdentityProvider.where({ id: providerId }).deleteAndCount();
    await restoreEnterprise();
    await data.cleanup();
  }
});
