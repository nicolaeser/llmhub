import "./support/oidc-env";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, afterAll, beforeAll } from "bun:test";
import { cookies } from "next/headers";
import { NextRequest } from "next/server";
import db from "@/lib/db/prisma";
import { approveAppConfirmation, loadAppConfirmation } from "@/lib/app-api/authorization";
import { APP_REQUEST_COOKIE, SESSION_COOKIE } from "@/lib/auth/cookie";
import { OIDC_STATE_COOKIE, resetOidcCache } from "@/lib/auth/oidc";
import { createSession } from "@/lib/auth/session";
import { verifyLoginSecondFactor } from "@/lib/auth/sign-in";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { pkceChallenge } from "@/lib/crypto";
import { normalizeMobileApp, patchEnterprise } from "@/lib/settings/enterprise";
import { GET as authorizeRoute } from "@/app/account/app/authorize/route";
import { POST as forgotInternal } from "@/app/internal-api/account/forgot-password/route";
import { POST as registerInternal } from "@/app/internal-api/account/register/route";
import { POST as forgotRoute } from "@/app/api/app/v1/auth/forgot-password/route";
import { POST as passwordRoute } from "@/app/api/app/v1/auth/password/route";
import { POST as registerRoute } from "@/app/api/app/v1/auth/register/route";
import { POST as secondFactorRoute } from "@/app/api/app/v1/auth/second-factor/route";
import { POST as signOutRoute } from "@/app/api/app/v1/auth/sign-out/route";
import { POST as discoverRoute } from "@/app/api/app/v1/auth/sso/discover/route";
import { POST as recheckRoute } from "@/app/api/app/v1/auth/sso/recheck/route";
import { POST as tokenRoute } from "@/app/api/app/v1/auth/token/route";
import { GET as instanceRoute } from "@/app/api/app/v1/instance/route";
import { GET as keysRoute } from "@/app/api/app/v1/keys/route";
import { GET as sessionRoute } from "@/app/api/app/v1/session/route";
import { GET as ssoCallback } from "@/app/sso/callback/route";
import { appCall as call } from "./support/app-api";
import { closeDatabase, uniqueName } from "./support/database";
import { documentationAddress, enrollTotp, givePassword, totpCode } from "./support/factors";
import { FAKE_OIDC_CLIENT_ID, FakeOidcProvider } from "./support/fake-oidc";
import { preserveSetting, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

const APP = "http://localhost:3000";
const mobileApp = (overrides: Record<string, unknown>) => normalizeMobileApp(overrides);
const provider = new FakeOidcProvider();
const operators = new TestData();
let restoreEnterprise: () => Promise<void>;
let providerId = "";
let providerSlug = "";

beforeAll(async () => {
  await provider.start();
  await operators.user();
  restoreEnterprise = await preserveSetting("enterprise");
  await ensureSystemCatalog();
  const created = await db.orm.public.IdentityProvider.create({
    slug: uniqueName("app-sso").slice(0, 40).replace(/-+$/, ""),
    name: "Fake IdP",
    issuer: provider.issuer,
    clientId: FAKE_OIDC_CLIENT_ID,
    roleMappings: [],
  });
  providerId = created.id;
  providerSlug = created.slug;
  resetOidcCache();
});

afterAll(async () => {
  await db.orm.public.Session.where((session) => session.sso.some((sso) => sso.providerId.eq(providerId))).deleteAndCount();
  if (providerId) await db.orm.public.IdentityProvider.where({ id: providerId }).deleteAndCount();
  await restoreEnterprise();
  resetOidcCache();
  await operators.cleanup();
  await provider.stop();
  await closeDatabase();
});

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier) };
}

function query(method: "sso" | "browser", challenge: string, state: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    redirect_uri: "llmhub://auth/callback",
    method,
    device_name: "Integration phone",
    platform: "ios",
    installation_id: randomUUID(),
    app_version: "1.0.0",
    ...extra,
  });
}

async function withCookies(values: Record<string, string>) {
  setRequestHeaders({ "x-forwarded-for": "203.0.113.40", "user-agent": "integration" });
  const store = await cookies();
  for (const [name, value] of Object.entries(values)) store.set(name, value);
}

async function authorize(search: string, cookieValues: Record<string, string> = {}) {
  await withCookies(cookieValues);
  const cookieHeader = Object.entries(cookieValues)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  const res = await authorizeRoute(
    new NextRequest(`${APP}/account/app/authorize?${search}`, {
      headers: cookieHeader ? { cookie: cookieHeader } : {},
    }),
  );
  return {
    res,
    location: res.headers.get("location") ?? "",
    requestCookie: res.cookies.get(APP_REQUEST_COOKIE)?.value ?? "",
    stateCookie: res.cookies.get(OIDC_STATE_COOKIE)?.value ?? "",
  };
}

async function callback(authorizeUrl: string, stateCookie: string, requestCookie: string, email: string | null) {
  const params = new URL(authorizeUrl).searchParams;
  const answer = email
    ? `code=${provider.approve(authorizeUrl, email)}&state=${params.get("state")}`
    : `error=login_required&state=${params.get("state")}`;
  setRequestHeaders({ "x-forwarded-for": "203.0.113.41" });
  const res = await ssoCallback(
    new NextRequest(`${APP}/sso/callback?${answer}`, {
      headers: {
        cookie: `${OIDC_STATE_COOKIE}=${stateCookie}; ${APP_REQUEST_COOKIE}=${requestCookie}`,
        "x-forwarded-for": "203.0.113.41",
      },
    }),
  );
  return res.headers.get("location") ?? "";
}

async function exchange(code: string, codeVerifier: string) {
  return call(tokenRoute, { method: "POST", body: { grantType: "authorization_code", code, codeVerifier } });
}

function returned(url: string) {
  const parsed = new URL(url);
  assert.equal(`${parsed.protocol}//${parsed.host}${parsed.pathname}`, "llmhub://auth/callback");
  return parsed.searchParams;
}

test("the authorize request validates every input and only ever returns to the app callback", async () => {
  const state = uniqueName("state");
  const { challenge } = pkce();
  const invalid: Record<string, string>[] = [
    { redirect_uri: "https://evil.example.com/cb" },
    { redirect_uri: "llmhub://auth/callback/extra" },
    { code_challenge_method: "plain" },
    { code_challenge: "short" },
    { platform: "windows" },
    { installation_id: "not-a-uuid" },
    { device_name: "bad\u0007name" },
    { extra: "1" },
  ];
  for (const bad of invalid) {
    const { location, requestCookie } = await authorize(query("browser", challenge, state, bad).toString());
    assert.equal(new URL(location).pathname, "/account/app/confirm", JSON.stringify(bad));
    assert.equal(new URL(location).searchParams.get("problem"), "invalid");
    assert.equal(requestCookie, "");
  }
  assert.equal(
    (await db.orm.public.AppAuthorization.where({ state }).aggregate((a) => ({ total: a.count() }))).total,
    0,
  );

  const ok = await authorize(query("browser", challenge, state).toString());
  assert.equal(new URL(ok.location).pathname, "/account/app/confirm");
  assert.match(ok.requestCookie, /^[0-9a-f]{64}$/);
  const cookie = ok.res.headers.get("set-cookie") ?? "";
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=lax/i);
  const row = await db.orm.public.AppAuthorization.where({ state }).firstOrThrow();
  assert.deepEqual([row.method, row.priorWebSessionId, row.userId], ["browser", null, null]);
  assert.notEqual(row.requestHash, ok.requestCookie);
  await db.orm.public.AppAuthorization.where({ state }).deleteAndCount();

  await patchEnterprise({ mobile_app: mobileApp({ enabled: false }) });
  try {
    const off = await authorize(query("browser", challenge, state).toString());
    const back = returned(off.location);
    assert.deepEqual([back.get("error"), back.get("state")], ["app_access_disabled", state]);
  } finally {
    await patchEnterprise({ mobile_app: mobileApp({ enabled: true }) });
  }
});

test("browser hand-off: the code works once with its verifier, and a web session made for the hand-off ends", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const state = uniqueName("state");
    const first = pkce();
    const started = await authorize(query("browser", first.challenge, state).toString());
    const web = await createSession(user.id, "TOTP", { ipAddress: null, userAgent: null });

    await withCookies({ [APP_REQUEST_COOKIE]: started.requestCookie, [SESSION_COOKIE]: web.cookie });
    const shown = await loadAppConfirmation(undefined);
    assert.equal(shown.kind, "confirm");
    const approved = await approveAppConfirmation();
    assert.ok(approved && !approved.error);
    const back = returned(approved.url);
    assert.equal(back.get("state"), state);
    const code = back.get("code") ?? "";
    assert.equal(
      (await db.orm.public.Session.where({ id: web.id }).aggregate((a) => ({ total: a.count() }))).total,
      0,
      "the hand-off web session is revoked",
    );

    const wrong = await exchange(code, pkce().verifier);
    assert.deepEqual([wrong.status, wrong.code], [400, "INVALID_GRANT"]);
    const afterWrong = await exchange(code, first.verifier);
    assert.deepEqual(
      [afterWrong.status, afterWrong.code],
      [400, "INVALID_GRANT"],
      "a wrong verifier consumes the code",
    );

    const second = pkce();
    const kept = await createSession(user.id, "TOTP", { ipAddress: null, userAgent: null });
    const again = await authorize(query("browser", second.challenge, state).toString(), {
      [SESSION_COOKIE]: kept.cookie,
    });
    await withCookies({ [APP_REQUEST_COOKIE]: again.requestCookie, [SESSION_COOKIE]: kept.cookie });
    const approvedAgain = await approveAppConfirmation();
    const secondCode = returned(approvedAgain?.url ?? "").get("code") ?? "";
    assert.equal(
      (await db.orm.public.Session.where({ id: kept.id }).aggregate((a) => ({ total: a.count() }))).total,
      1,
      "a web session that existed before stays",
    );

    const issued = await exchange(secondCode, second.verifier);
    assert.equal(issued.status, 200);
    const token = (issued.data!.session as { token: string; factor: string }).token;
    assert.equal((issued.data!.session as { factor: string }).factor, "TOTP");
    const session = await call(sessionRoute, { token });
    assert.equal(session.status, 200);
    const replay = await exchange(secondCode, second.verifier);
    assert.deepEqual([replay.status, replay.code], [400, "INVALID_GRANT"]);

    const third = pkce();
    const late = await authorize(query("browser", third.challenge, state).toString(), {
      [SESSION_COOKIE]: kept.cookie,
    });
    await withCookies({ [APP_REQUEST_COOKIE]: late.requestCookie, [SESSION_COOKIE]: kept.cookie });
    const lateCode = returned((await approveAppConfirmation())?.url ?? "").get("code") ?? "";
    await db.orm.public.AppAuthorization.where({ state, consumedAt: null }).updateAndCount({
      codeExpiresAt: new Date(Date.now() - 1000),
    });
    const expired = await exchange(lateCode, third.verifier);
    assert.deepEqual([expired.status, expired.code], [400, "INVALID_GRANT"]);

    const fourth = pkce();
    const blocked = await authorize(query("browser", fourth.challenge, state).toString(), {
      [SESSION_COOKIE]: kept.cookie,
    });
    await withCookies({ [APP_REQUEST_COOKIE]: blocked.requestCookie, [SESSION_COOKIE]: kept.cookie });
    const blockedCode = returned((await approveAppConfirmation())?.url ?? "").get("code") ?? "";
    await db.orm.public.User.where({ id: user.id }).update({ blocked: true });
    const refused = await exchange(blockedCode, fourth.verifier);
    assert.deepEqual([refused.status, refused.code], [400, "INVALID_GRANT"]);
  } finally {
    await data.cleanup();
  }
});

async function ssoAppSession(email: string, backgroundVerification: boolean) {
  await patchEnterprise({ mobile_app: mobileApp({ enabled: true, background_verification: backgroundVerification }) });
  const state = uniqueName("state");
  const { verifier, challenge } = pkce();
  const started = await authorize(query("sso", challenge, state, { provider: providerSlug }).toString());
  const authorizeUrl = new URL(started.location);
  assert.equal(authorizeUrl.origin, provider.issuer);
  const scope = authorizeUrl.searchParams.get("scope") ?? "";
  const confirmAt = await callback(started.location, started.stateCookie, started.requestCookie, email);
  assert.equal(new URL(confirmAt).pathname, "/account/app/confirm");
  await withCookies({ [APP_REQUEST_COOKIE]: started.requestCookie });
  const shown = await loadAppConfirmation(undefined);
  assert.equal(shown.kind, "confirm");
  const approved = await approveAppConfirmation();
  const code = returned(approved?.url ?? "").get("code") ?? "";
  const issued = await exchange(code, verifier);
  assert.equal(issued.status, 200);
  const grant = issued.data?.session as { token: string; id: string; factor: string };
  return { scope, token: grant.token, sessionId: grant.id, factor: grant.factor };
}

test("SSO method: the callback creates no web session, and the app session gets its own SsoSession", async () => {
  const email = `${uniqueName("sso")}@example.test`;
  try {
    const plain = await ssoAppSession(email, false);
    assert.equal(plain.factor, "SSO");
    assert.equal(plain.scope.split(" ").includes("offline_access"), false);
    const sessionView = await call(sessionRoute, { token: plain.token });
    assert.deepEqual((sessionView.data?.sso as { provider: { slug: string; name: string } | null } | null)?.provider, {
      slug: providerSlug,
      name: "Fake IdP",
    });
    const user = await db.orm.public.User.where({ email }).firstOrThrow();
    assert.equal(
      (await db.orm.public.Session.where({ userId: user.id, kind: "web" }).aggregate((a) => ({ total: a.count() }))).total,
      0,
    );
    const plainSso = await db.orm.public.SsoSession.where({ sessionId: plain.sessionId }).firstOrThrow();
    assert.equal(plainSso.refreshToken, null);

    const verified = await ssoAppSession(email, true);
    assert.equal(verified.scope.split(" ").includes("offline_access"), true);
    const verifiedSso = await db.orm.public.SsoSession.where({ sessionId: verified.sessionId }).firstOrThrow();
    assert.notEqual(verifiedSso.refreshToken, null);
    assert.equal(verifiedSso.refusal, "end_session");
    assert.notEqual(plainSso.sid, verifiedSso.sid);
  } finally {
    await patchEnterprise({ mobile_app: mobileApp({ enabled: true, background_verification: false }) });
    await db.orm.public.User.where({ email }).deleteAndCount();
  }
});

test("SSO re-check: only sign-out and re-check work while due; same identity replaces, other identity revokes", async () => {
  const email = `${uniqueName("recheck")}@example.test`;
  const other = `${uniqueName("other")}@example.test`;
  try {
    const due = async (sessionId: string) => {
      await db.orm.public.SsoSession.where({ sessionId }).update({
        refreshToken: null,
        validatedAt: new Date(Date.now() - 3 * 86_400_000),
      });
    };
    const session = await ssoAppSession(email, false);
    await due(session.sessionId);
    const blocked = await call(keysRoute, { token: session.token });
    assert.deepEqual([blocked.status, blocked.code], [401, "SSO_RECHECK"]);

    const start = async (token: string) => {
      const { verifier, challenge } = pkce();
      const state = uniqueName("state");
      const res = await call(recheckRoute, { method: "POST", token, body: { codeChallenge: challenge, state } });
      assert.equal(res.status, 200);
      const url = new URL((res.data as { authorizeUrl: string }).authorizeUrl);
      const resumed = await authorize(url.search.slice(1));
      assert.equal(new URL(resumed.location).searchParams.get("prompt"), "none");
      return { resumed, verifier, state };
    };

    const quiet = await start(session.token);
    const refusedBack = returned(
      await callback(quiet.resumed.location, quiet.resumed.stateCookie, quiet.resumed.requestCookie, null),
    );
    assert.deepEqual([refusedBack.get("error"), refusedBack.get("state")], ["login_required", quiet.state]);
    assert.equal(
      (await db.orm.public.Session.where({ id: session.sessionId }).aggregate((a) => ({ total: a.count() }))).total,
      1,
      "login_required keeps the old session",
    );

    const same = await start(session.token);
    const sameBack = returned(
      await callback(same.resumed.location, same.resumed.stateCookie, same.resumed.requestCookie, email),
    );
    const replaced = await exchange(sameBack.get("code") ?? "", same.verifier);
    assert.equal(replaced.status, 200);
    const fresh = replaced.data?.session as { token: string; id: string };
    assert.notEqual(fresh.id, session.sessionId);
    assert.equal(
      (await db.orm.public.Session.where({ id: session.sessionId }).aggregate((a) => ({ total: a.count() }))).total,
      0,
      "the old row is replaced",
    );
    assert.equal((await call(keysRoute, { token: fresh.token })).code, undefined);

    await due(fresh.id);
    const stranger = await start(fresh.token);
    const strangerBack = returned(
      await callback(stranger.resumed.location, stranger.resumed.stateCookie, stranger.resumed.requestCookie, other),
    );
    assert.equal(strangerBack.get("error"), "access_denied");
    assert.equal(
      (await db.orm.public.Session.where({ id: fresh.id }).aggregate((a) => ({ total: a.count() }))).total,
      0,
      "another identity revokes the session",
    );

    const last = await ssoAppSession(email, false);
    await due(last.sessionId);
    const out = await call(signOutRoute, { method: "POST", token: last.token, body: {} });
    assert.equal(out.status, 204, "a re-check-due session can still sign out");
  } finally {
    await db.orm.public.User.where((row) => row.email.in([email, other])).deleteAndCount();
  }
});

test("a challenge continues only over the transport that issued it", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const password = await givePassword(user.id);
    const { secret } = await enrollTotp(user.id);
    setRequestHeaders({ "x-forwarded-for": documentationAddress() });
    const appStep = await call(passwordRoute, { method: "POST", body: { email: user.email, password } });
    const appToken = appStep.data?.challengeToken as string;
    await withCookies({ llmhub_challenge: appToken });
    await assert.rejects(
      verifyLoginSecondFactor({ method: "totp", code: await totpCode(secret) }),
      (err: unknown) => err instanceof Error && /LOGIN_CHALLENGE_EXPIRED|Unauthorized/.test(err.message),
    );

    setRequestHeaders({ "x-forwarded-for": documentationAddress() });
    const { passwordSignIn } = await import("@/lib/auth/sign-in");
    await passwordSignIn({ email: user.email, password });
    const webToken = (await cookies()).get("llmhub_challenge")?.value ?? "";
    assert.match(webToken, /^[0-9a-f]{64}$/);
    const crossed = await call(secondFactorRoute, {
      method: "POST",
      body: {
        challengeToken: webToken,
        method: "totp",
        code: await totpCode(secret),
        device: { name: "Integration phone", platform: "ios", installationId: randomUUID(), appVersion: "1.0.0" },
      },
    });
    assert.deepEqual([crossed.status, crossed.code], [401, "LOGIN_CHALLENGE_EXPIRED"]);
  } finally {
    await data.cleanup();
  }
});

test("forgot-password and register answer like their console routes", async () => {
  const internal = (route: typeof forgotInternal, body: unknown) =>
    route(
      new NextRequest(`${APP}/internal-api/account/x`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: APP, "x-forwarded-for": "203.0.113.50" },
        body: JSON.stringify(body),
      }),
    );
  const email = `${uniqueName("reset")}@example.test`;
  const web = await internal(forgotInternal, { email });
  const app = await call(forgotRoute, { method: "POST", body: { email } });
  assert.equal(app.status, web.status);
  if (web.status !== 200) assert.equal(app.code, ((await web.json()) as { code: string }).code);

  await patchEnterprise({ registration_enabled: false });
  const closed = await call(registerRoute, {
    method: "POST",
    body: {
      username: uniqueName("reg"),
      email: `${uniqueName("reg")}@example.test`,
      password: "Correct-Horse-9-Battery",
    },
  });
  assert.deepEqual([closed.status, closed.code], [403, "REGISTRATION_DISABLED"]);

  const username = uniqueName("reg");
  await patchEnterprise({ registration_enabled: true });
  await db.orm.public.IdentityProvider.where({ id: providerId }).update({ enabled: false });
  try {
    const opened = await call(registerRoute, {
      method: "POST",
      body: { username, email: `${username}@example.test`, password: "Correct-Horse-9-Battery" },
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.data?.step, "enroll");
    assert.match(String(opened.data?.challengeToken), /^[0-9a-f]{64}$/);
    const challenge = await db.orm.public.LoginChallenge.where((row) =>
      row.user.some((user) => user.username.eq(username)),
    ).firstOrThrow();
    assert.equal(challenge.transport, "app");
    const duplicate = await internal(registerInternal, {
      username,
      email: `${username}@example.test`,
      password: "Correct-Horse-9-Battery",
    });
    assert.equal(((await duplicate.json()) as { code: string }).code, "USER_EXISTS");
  } finally {
    await patchEnterprise({ registration_enabled: false });
    await db.orm.public.IdentityProvider.where({ id: providerId }).update({ enabled: true });
    await db.orm.public.User.where({ username }).deleteAndCount();
  }
});

test("multi-provider SSO: instance lists login providers, discover resolves domain, authorize requires slug when several exist", async () => {
  const secondSlug = uniqueName("second-sso").slice(0, 40).replace(/-+$/, "");
  const second = await db.orm.public.IdentityProvider.create({
    slug: secondSlug,
    name: "Second IdP",
    issuer: provider.issuer,
    clientId: FAKE_OIDC_CLIENT_ID,
    domains: ["acme-discover.example.test"],
    showOnLogin: false,
    roleMappings: [],
  });
  try {
    const meta = await call(instanceRoute, {});
    assert.equal(meta.status, 200);
    const sso = (meta.data!.signIn as { sso: { providers: { slug: string; name: string }[]; discovery: boolean } }).sso;
    assert.equal(sso.discovery, true);
    assert.ok(sso.providers.some((entry) => entry.slug === providerSlug));
    assert.equal(sso.providers.some((entry) => entry.slug === secondSlug), false);

    const found = await call(discoverRoute, { method: "POST", body: { email: "ada@acme-discover.example.test" } });
    assert.equal(found.status, 200);
    assert.equal(found.data?.provider, secondSlug);
    const missing = await call(discoverRoute, { method: "POST", body: { email: "ada@unknown.example.test" } });
    assert.deepEqual([missing.status, missing.code], [404, "SSO_NOT_FOUND"]);

    const state = uniqueName("state");
    const { challenge } = pkce();
    const ambiguous = await authorize(query("sso", challenge, state).toString());
    const ambiguousBack = returned(ambiguous.location);
    assert.deepEqual([ambiguousBack.get("error"), ambiguousBack.get("state")], ["sso_unavailable", state]);

    const explicit = await authorize(query("sso", challenge, state, { provider: secondSlug }).toString());
    assert.equal(new URL(explicit.location).origin, provider.issuer);
    await db.orm.public.AppAuthorization.where({ state }).deleteAndCount();
  } finally {
    await db.orm.public.IdentityProvider.where({ id: second.id }).deleteAndCount();
  }
});
