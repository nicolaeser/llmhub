import "./support/oidc-env";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { cookies } from "next/headers";
import { NextRequest } from "next/server";
import type { AuthenticatedSession } from "@/types/auth";
import db from "@/lib/db/prisma";
import { env } from "@/lib/env";
import { SESSION_COOKIE, signSessionToken, SSO_UNVERIFIED_LIMIT_MS } from "@/lib/auth/cookie";
import { startAppRolesCheck, readAppRolesCheck } from "@/lib/auth/app-roles-check";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { OIDC_STATE_COOKIE, resetOidcCache } from "@/lib/auth/oidc";
import { digest, pkceChallenge, randomToken } from "@/lib/crypto";
import { ensureSystemCatalog } from "@/lib/bootstrap/system-catalog";
import { createIdentityProvider, setAppRolesMode, updateIdentityProvider } from "@/lib/settings/sign-in";
import { GET as ssoLogin } from "@/app/sso/login/route";
import { GET as ssoCallback } from "@/app/sso/callback/route";
import { POST as backchannelLogoutRoute } from "@/app/sso/backchannel-logout/route";
import { GET as expiredRoute } from "@/app/internal-api/account/expired/route";
import { requireAuth } from "@/lib/auth/guards";
import { REQUEST_PATH_HEADER } from "@/lib/auth/return-path";
import { getSession, SSO_RECHECK } from "@/lib/auth/session";
import { revalidateSsoSessions, SSO_REVALIDATE_INTERVAL_MS } from "@/lib/auth/sso-sessions";
import { restoreOwnCredentials } from "@/lib/auth/credentials";
import { restoreUserCredentials, usersConsole } from "@/lib/auth/users";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { mintTryBearer } from "@/lib/gateway/access/try-bearer";
import { authenticateManagementKey } from "@/lib/management/auth";
import { closeDatabase, uniqueName } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";

const CLIENT_ID = "hub-integration";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ecKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const provider = {
  basic: false,
  alg: "RS256" as "RS256" | "ES256",
  offersAppRoles: false,
  appRoles: null as string[] | null,
  refreshAnswer: "valid" as "valid" | "unavailable" | "rate_limited",
  offlineAccess: true,
};
const issued = new Map<
  string,
  { challenge: string; nonce: string; email: string; nonceOverride?: string; scope?: string; sid?: string }
>();
const refreshGrants = new Map<string, { email: string; sid: string }>();
const tokenRequests: URLSearchParams[] = [];
let issuer = "";
let server: Server;
let providerId = "";
let restoreRoleCheck: () => Promise<void>;

async function count(query: { all: () => PromiseLike<unknown[]> }) {
  return (await query.all()).length;
}

function idToken(claims: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  if (provider.alg === "ES256") {
    const body = `${encode({ alg: "ES256", kid: "ec" })}.${encode(claims)}`;
    const signature = sign("sha256", Buffer.from(body), { key: ecKeys.privateKey, dsaEncoding: "ieee-p1363" });
    return `${body}.${signature.toString("base64url")}`;
  }
  const body = `${encode({ alg: "RS256", kid: "it" })}.${encode(claims)}`;
  const signer = createSign("RSA-SHA256");
  signer.update(body);
  return `${body}.${signer.sign(privateKey).toString("base64url")}`;
}

function clientCredentials(req: IncomingMessage, form: URLSearchParams) {
  if (!provider.basic) return { id: form.get("client_id"), secret: form.get("client_secret") };
  const raw = Buffer.from((req.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString("utf8");
  const [id = "", secret = ""] = raw.split(":").map((part) => decodeURIComponent(part.replace(/\+/g, " ")));
  return form.get("client_secret") ? { id: "", secret: "" } : { id, secret };
}

function refreshAnswer(form: URLSearchParams) {
  const grant = refreshGrants.get(form.get("refresh_token") ?? "");
  if (provider.refreshAnswer === "unavailable") return { status: 503, body: { error: "temporarily_unavailable" } };
  if (provider.refreshAnswer === "rate_limited") return { status: 429, body: { error: "slow_down" } };
  if (!grant) return { status: 400, body: { error: "invalid_grant" } };
  refreshGrants.delete(form.get("refresh_token") ?? "");
  const rotated = uniqueName("refresh");
  refreshGrants.set(rotated, grant);
  const now = Math.floor(Date.now() / 1000);
  return {
    status: 200,
    body: {
      id_token: idToken({
        iss: issuer,
        aud: CLIENT_ID,
        exp: now + 300,
        iat: now,
        sub: `sub-${grant.email}`,
        sid: grant.sid,
        ...(provider.appRoles ? { app_roles: provider.appRoles } : {}),
      }),
      refresh_token: rotated,
    },
  };
}

function identityProvider(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", issuer);
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/.well-known/openid-configuration") {
    return json(200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      token_endpoint_auth_methods_supported: provider.basic
        ? ["client_secret_basic", "client_secret_post"]
        : ["client_secret_post"],
      ...(provider.offersAppRoles
        ? {
            scopes_supported: ["openid", "email", "profile", "app_roles", ...(provider.offlineAccess ? ["offline_access"] : [])],
            backchannel_logout_supported: true,
          }
        : {}),
    });
  }
  if (url.pathname === "/jwks") {
    return json(200, {
      keys: [
        { ...publicKey.export({ format: "jwk" }), kid: "it", alg: "RS256", use: "sig" },
        { ...ecKeys.publicKey.export({ format: "jwk" }), kid: "ec", alg: "ES256", use: "sig" },
      ],
    });
  }
  if (url.pathname === "/token" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const form = new URLSearchParams(raw);
      tokenRequests.push(form);
      if (form.get("grant_type") === "refresh_token") {
        const answer = refreshAnswer(form);
        return json(answer.status, answer.body);
      }
      const grant = issued.get(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const client = clientCredentials(req, form);
      if (
        !grant ||
        client.secret !== process.env.OIDC_CLIENT_SECRET ||
        client.id !== CLIENT_ID ||
        pkceChallenge(verifier) !== grant.challenge
      ) {
        return json(400, { error: "invalid_grant" });
      }
      const now = Math.floor(Date.now() / 1000);
      const sid = grant.sid ?? uniqueName("sid");
      const offline = (grant.scope ?? "").split(" ").includes("offline_access");
      const refreshToken = offline ? uniqueName("refresh") : "";
      if (refreshToken) refreshGrants.set(refreshToken, { email: grant.email, sid });
      return json(200, {
        id_token: idToken({
          iss: issuer,
          aud: CLIENT_ID,
          exp: now + 300,
          iat: now,
          nonce: grant.nonceOverride ?? grant.nonce,
          sub: `sub-${grant.email}`,
          sid,
          email: grant.email,
          email_verified: true,
          ...(provider.appRoles ? { app_roles: provider.appRoles } : {}),
        }),
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
      });
    });
    return;
  }
  json(404, {});
}

before(async () => {
  server = createServer(identityProvider);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  restoreRoleCheck = await preserveSetting("app_roles_check");
  await ensureSystemCatalog();
  const created = await db.orm.public.IdentityProvider.create({
    slug: uniqueName("sso").slice(0, 40).replace(/-+$/, ""),
    name: "",
    issuer,
    clientId: CLIENT_ID,
    roleMappings: [],
  });
  providerId = created.id;
});

after(async () => {
  await db.orm.public.Session.where((session) => session.sso.some((sso) => sso.providerId.eq(providerId))).deleteAndCount();
  await db.orm.public.IdentityProvider.where({ id: providerId }).deleteAndCount();
  await restoreRoleCheck();
  await new Promise((resolve) => server.close(resolve));
  await closeDatabase();
});

async function signInAs(
  email: string,
  options: { sessionCookie?: string; nonceOverride?: string; sid?: string; silent?: boolean; returnTo?: string } = {},
) {
  const silent = options.silent ? "&prompt=none" : "";
  const returnTo = encodeURIComponent(options.returnTo ?? "/keys?tab=mine");
  const started = await ssoLogin(new NextRequest(`http://localhost:3000/sso/login?return=${returnTo}${silent}`));
  const authorize = new URL(started.headers.get("location") ?? "");
  const stateCookie = started.cookies.get(OIDC_STATE_COOKIE)?.value ?? "";
  const params = authorize.searchParams;
  const code = uniqueName("code");
  issued.set(code, {
    challenge: params.get("code_challenge") ?? "",
    nonce: params.get("nonce") ?? "",
    email,
    nonceOverride: options.nonceOverride,
    scope: params.get("scope") ?? "",
    sid: options.sid,
  });
  const cookies = [`${OIDC_STATE_COOKIE}=${stateCookie}`, ...(options.sessionCookie ? [`${SESSION_COOKIE}=${options.sessionCookie}`] : [])];
  const res = await ssoCallback(
    new NextRequest(`http://localhost:3000/sso/callback?code=${code}&state=${params.get("state")}`, {
      headers: { cookie: cookies.join("; "), "x-forwarded-for": "198.51.100.30" },
    }),
  );
  return { authorize, res, location: new URL(res.headers.get("location") ?? "") };
}

test("SSO uses an authorization code with PKCE and a state distinct from the nonce", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const { authorize } = await signInAs(user.email);
    const params = authorize.searchParams;
    assert.equal(`${authorize.origin}${authorize.pathname}`, `${issuer}/authorize`);
    assert.equal(params.get("response_type"), "code");
    assert.equal(params.get("client_id"), CLIENT_ID);
    assert.equal(params.get("redirect_uri"), `${env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "")}/sso/callback`);
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.ok(params.get("state"));
    assert.ok(params.get("nonce"));
    assert.notEqual(params.get("state"), params.get("nonce"));
    const token = tokenRequests.at(-1);
    assert.equal(token?.get("grant_type"), "authorization_code");
    assert.equal(pkceChallenge(token?.get("code_verifier") ?? ""), params.get("code_challenge"));
  } finally {
    await data.cleanup();
  }
});

test("the SSO callback rotates the browser session and records the SSO factor", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const previousToken = randomToken();
    const previous = await db.orm.public.Session.create({
      userId: user.id,
      tokenHash: digest(previousToken),
      secondFactor: "TOTP",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const { res, location } = await signInAs(user.email, { sessionCookie: await signSessionToken(previousToken) });

    assert.equal(`${location.pathname}${location.search}`, "/keys?tab=mine");
    assert.equal(await count(db.orm.public.Session.where({ id: previous.id })), 0);
    const cookie = res.cookies.get(SESSION_COOKIE)?.value ?? "";
    const sessions = await db.orm.public.Session.where({ userId: user.id }).all();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].tokenHash, digest(cookie.split(".")[0]));
    assert.equal(sessions[0].secondFactor, "SSO");
    assert.equal(sessions[0].ipAddress, "198.51.100.30");
    assert.equal(res.cookies.get(OIDC_STATE_COOKIE)?.value, "");
  } finally {
    await data.cleanup();
  }
});

test("SSO creates viewer accounts on first sign-in and never signs in the owner", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    const owner = await data.user({ isOwner: true });
    const created = await signInAs(email);
    assert.equal(created.location.pathname, "/keys");
    const user = await db.orm.public.User.where({ email }).include("role").firstOrThrow();
    data.ownUser(user.id);
    assert.equal(user.role?.templateKey, "viewer");
    assert.equal(user.isOwner, false);

    const refused = await signInAs(owner.email);
    assert.equal(refused.location.searchParams.get("sso"), "owner");
    assert.equal(refused.res.cookies.get(SESSION_COOKIE), undefined);
    assert.equal(await count(db.orm.public.Session.where({ userId: owner.id })), 0);
  } finally {
    await data.cleanup();
  }
});

test("an ID token for another nonce or a blocked user does not start a session", async () => {
  const data = new TestData();
  try {
    const user = await data.user();
    const replayed = await signInAs(user.email, { nonceOverride: "a-nonce-from-another-sign-in" });
    assert.equal(replayed.location.searchParams.get("sso"), "error");

    await db.orm.public.User.where({ id: user.id }).update({ blocked: true });
    const blocked = await signInAs(user.email);
    assert.equal(blocked.location.searchParams.get("sso"), "blocked");
    assert.equal(await count(db.orm.public.Session.where({ userId: user.id })), 0);
  } finally {
    await data.cleanup();
  }
});

test("SSO accepts ES256 ID tokens and client_secret_basic and stores the identity link", async () => {
  const data = new TestData();
  provider.basic = true;
  provider.alg = "ES256";
  resetOidcCache();
  try {
    const user = await data.user();
    const { location } = await signInAs(user.email);
    assert.equal(location.pathname, "/keys");
    const token = tokenRequests.at(-1);
    assert.equal(token?.get("client_secret"), null);
    const link = await db.orm.public.UserIdentity.where({ userId: user.id }).firstOrThrow();
    assert.equal(link.issuer, issuer);
    assert.equal(link.subject, `sub-${user.email}`);
  } finally {
    provider.basic = false;
    provider.alg = "RS256";
    resetOidcCache();
    await data.cleanup();
  }
});

async function withProviderRoles(mode: boolean) {
  await db.orm.public.IdentityProvider.where({ id: providerId }).update({ appRoles: mode });
}

const checked = (userId: string) => readAppRolesCheck(userId, { id: providerId, issuer });

const appRolesOf = (view: { providers: { id: string; appRoles: boolean }[] }) =>
  view.providers.find((entry) => entry.id === providerId)?.appRoles;

async function startCheckAs(session: AuthenticatedSession, email: string) {
  const { authorize, checkCookie } = await runAsPrincipal(session, async () => {
    const { url } = await startAppRolesCheck({ id: providerId });
    return { authorize: new URL(url), checkCookie: (await cookies()).get(OIDC_STATE_COOKIE)?.value ?? "" };
  });
  const code = uniqueName("code");
  issued.set(code, {
    challenge: authorize.searchParams.get("code_challenge") ?? "",
    nonce: authorize.searchParams.get("nonce") ?? "",
    email,
  });
  const callback = new NextRequest(
    `http://localhost:3000/sso/callback?code=${code}&state=${authorize.searchParams.get("state")}`,
    { headers: { cookie: `${OIDC_STATE_COOKIE}=${checkCookie}` } },
  );
  return { authorize, callback };
}

async function checkAs(session: AuthenticatedSession, email: string) {
  return runAsPrincipal(session, async () => {
    const { url } = await startAppRolesCheck({ id: providerId });
    const authorize = new URL(url);
    const checkCookie = (await cookies()).get(OIDC_STATE_COOKIE)?.value ?? "";
    const code = uniqueName("code");
    issued.set(code, {
      challenge: authorize.searchParams.get("code_challenge") ?? "",
      nonce: authorize.searchParams.get("nonce") ?? "",
      email,
    });
    const res = await ssoCallback(
      new NextRequest(`http://localhost:3000/sso/callback?code=${code}&state=${authorize.searchParams.get("state")}`, {
        headers: { cookie: `${OIDC_STATE_COOKIE}=${checkCookie}` },
      }),
    );
    return { authorize, res, location: new URL(res.headers.get("location") ?? "") };
  });
}

test("an upgraded installation keeps everyone signed in with their role when the provider starts offering app roles", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const templateOf = async () =>
    (await db.orm.public.User.where({ email }).include("role").firstOrThrow()).role?.templateKey;
  try {
    await data.user();
    provider.appRoles = ["finance"];
    resetOidcCache();
    const unoffered = await signInAs(email);
    assert.equal(unoffered.authorize.searchParams.get("scope"), "openid email profile");
    data.ownUser((await db.orm.public.User.where({ email }).firstOrThrow()).id);
    assert.equal(await templateOf(), "viewer");

    provider.offersAppRoles = true;
    provider.appRoles = [];
    resetOidcCache();
    const offered = await signInAs(email);
    assert.equal(offered.authorize.searchParams.get("scope"), "openid email profile app_roles");
    assert.equal(offered.location.pathname, "/keys");
    assert.ok(offered.res.cookies.get(SESSION_COOKIE)?.value);
    assert.equal(await templateOf(), "viewer");
  } finally {
    provider.offersAppRoles = false;
    provider.appRoles = null;
    resetOidcCache();
    await data.cleanup();
  }
});

test("with roles from the provider, sign-in follows the app_roles claim and refuses people without a role", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const templateOf = async () =>
    (await db.orm.public.User.where({ email }).include("role").firstOrThrow()).role?.templateKey;
  try {
    await data.user();
    await withProviderRoles(true);
    provider.offersAppRoles = true;
    provider.appRoles = ["finance"];
    resetOidcCache();
    const first = await signInAs(email);
    assert.equal(first.location.pathname, "/keys");
    const user = await db.orm.public.User.where({ email }).firstOrThrow();
    data.ownUser(user.id);
    assert.equal(await templateOf(), "finance");

    provider.appRoles = ["viewer", "admin"];
    await signInAs(email);
    assert.equal(await templateOf(), "admin");
    assert.ok(await count(db.orm.public.Session.where({ userId: user.id })));

    provider.appRoles = [];
    const refused = await signInAs(email);
    assert.equal(refused.location.searchParams.get("sso"), "no_role");
    assert.equal(refused.res.cookies.get(SESSION_COOKIE), undefined);
    assert.equal(await count(db.orm.public.Session.where({ userId: user.id })), 0);
    assert.equal(await templateOf(), "admin");
  } finally {
    await withProviderRoles(false);
    provider.offersAppRoles = false;
    provider.appRoles = null;
    resetOidcCache();
    await data.cleanup();
  }
});

test("roles from the provider turn on only after a check sign-in whose app roles contain admin", async () => {
  const data = new TestData();
  const checker = `${uniqueName("checker")}@example.test`;
  try {
    const owner = await data.user({ isOwner: true });
    const session = sessionOf(owner, { owner: true });
    await withProviderRoles(false);
    provider.offersAppRoles = true;
    resetOidcCache();
    const turnOn = () => runAsPrincipal(session, () => setAppRolesMode({ id: providerId, on: true }));
    await assert.rejects(turnOn(), { message: "APP_ROLES_CHECK_REQUIRED" });

    provider.appRoles = ["viewer"];
    const viewerCheck = await checkAs(session, checker);
    assert.equal(viewerCheck.authorize.searchParams.get("scope"), "openid email profile app_roles");
    assert.equal(`${viewerCheck.location.pathname}${viewerCheck.location.search}`, "/settings?tab=sign-in");
    assert.equal(viewerCheck.res.cookies.get(SESSION_COOKIE), undefined);
    assert.equal((await checked(owner.id))?.result, "no_admin");
    await assert.rejects(turnOn(), { message: "APP_ROLES_CHECK_REQUIRED" });

    provider.appRoles = ["admin"];
    await checkAs(session, checker);
    assert.deepEqual(await checked(owner.id).then((check) => [check?.result, check?.email]), [
      "admin",
      checker,
    ]);
    assert.equal(appRolesOf(await turnOn()), true);
    assert.equal(appRolesOf(await runAsPrincipal(session, () => setAppRolesMode({ id: providerId, on: false }))), false);
    assert.equal(await count(db.orm.public.User.where({ email: checker })), 0);
    assert.equal(await count(db.orm.public.UserIdentity.where({ issuer })), 0);
    const audits = await db.orm.public.GatewayAuditLog.where({ actor: owner.id, action: "identity_provider.app_roles_mode" })
      .orderBy((row) => row.createdAt.asc())
      .all();
    assert.deepEqual(
      audits.map((row) => [row.objectId, JSON.parse(row.afterJson)]),
      [
        [providerId, { appRoles: true }],
        [providerId, { appRoles: false }],
      ],
    );
  } finally {
    await withProviderRoles(false);
    provider.offersAppRoles = false;
    provider.appRoles = null;
    resetOidcCache();
    await data.cleanup();
  }
});

test("a new identity provider takes its roles from the provider when it offers app roles", async () => {
  const data = new TestData();
  const created: string[] = [];
  try {
    const owner = await data.user({ isOwner: true });
    const session = sessionOf(owner, { owner: true });
    provider.offersAppRoles = true;
    resetOidcCache();
    const form = (touched: boolean) => ({
      name: "Second sign-in",
      slug: uniqueName("second").slice(0, 40).replace(/-+$/, ""),
      preset: "generic",
      issuer,
      client_id: `${CLIENT_ID}-second`,
      client_secret: "second-secret",
      clear_client_secret: false,
      scopes: "openid email profile",
      groups_claim: "",
      role_mappings: [],
      default_role_id: "",
      default_org_id: "",
      org_id: "",
      domains: [],
      show_on_login: true,
      enabled: false,
      sso_only: false,
      role_fields_touched: touched,
    });
    const create = async (touched: boolean) => {
      const input = form(touched);
      const view = await runAsPrincipal(session, () => createIdentityProvider(input));
      const entry = view.providers.find((row) => row.slug === input.slug);
      assert.ok(entry);
      created.push(entry.id);
      return { input, entry };
    };

    assert.equal((await create(true)).entry.appRoles, false);
    const offered = await create(false);
    assert.equal(offered.entry.appRoles, true);
    const updated = await runAsPrincipal(session, () =>
      updateIdentityProvider({ ...offered.input, id: offered.entry.id, name: "Renamed", role_fields_touched: true }),
    );
    assert.equal(updated.providers.find((row) => row.id === offered.entry.id)?.appRoles, true);
  } finally {
    if (created.length) await db.orm.public.IdentityProvider.where((row) => row.id.in(created)).deleteAndCount();
    provider.offersAppRoles = false;
    resetOidcCache();
    await data.cleanup();
  }
});

test("a role check finished without the admin's session or by a viewer never exchanges the code", async () => {
  const data = new TestData();
  const checker = `${uniqueName("checker")}@example.test`;
  try {
    const owner = await data.user({ isOwner: true });
    const viewerUser = await data.user();
    const owned = sessionOf(owner, { owner: true });
    const viewer = sessionOf(viewerUser, { permissions: ["settings:read"] });
    await withProviderRoles(false);
    provider.offersAppRoles = true;
    provider.appRoles = ["admin"];
    resetOidcCache();
    const before = tokenRequests.length;
    const signedOut = await startCheckAs(owned, checker);
    const asNobody = await ssoCallback(signedOut.callback);
    assert.equal(new URL(asNobody.headers.get("location") ?? "").pathname, "/account/login");
    const asViewer = await startCheckAs(owned, checker);
    const viewerRes = await runAsPrincipal(viewer, () => ssoCallback(asViewer.callback));
    assert.equal(new URL(viewerRes.headers.get("location") ?? "").pathname, "/account/login");
    assert.equal(tokenRequests.length, before);
    assert.equal(await checked(owner.id), null);
    assert.equal(await checked(viewerUser.id), null);
    assert.equal(await count(db.orm.public.User.where({ email: checker })), 0);
  } finally {
    await withProviderRoles(false);
    provider.offersAppRoles = false;
    provider.appRoles = null;
    resetOidcCache();
    await data.cleanup();
  }
});

test("a sign-in state completed by a settings manager signs in normally and records no check", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    const owner = await data.user({ isOwner: true });
    await withProviderRoles(false);
    provider.offersAppRoles = true;
    provider.appRoles = ["admin"];
    resetOidcCache();
    const { location, res } = await runAsPrincipal(sessionOf(owner, { owner: true }), () => signInAs(email));
    assert.equal(location.pathname, "/keys");
    assert.ok(res.cookies.get(SESSION_COOKIE)?.value);
    data.ownUser((await db.orm.public.User.where({ email }).firstOrThrow()).id);
    assert.equal(await checked(owner.id), null);
  } finally {
    await withProviderRoles(false);
    provider.offersAppRoles = false;
    provider.appRoles = null;
    resetOidcCache();
    await data.cleanup();
  }
});

function logoutToken(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  return idToken({
    iss: issuer,
    aud: CLIENT_ID,
    iat: now,
    exp: now + 120,
    jti: uniqueName("jti"),
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
    ...claims,
  });
}

function backchannel(token: string) {
  return backchannelLogoutRoute(
    new NextRequest("http://localhost:3000/sso/backchannel-logout", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ logout_token: token }).toString(),
    }),
  );
}

const afterInterval = () => new Date(Date.now() + SSO_REVALIDATE_INTERVAL_MS + 60_000);

async function withRolesFromProvider<T>(roles: string[], run: () => Promise<T>): Promise<T> {
  await withProviderRoles(true);
  provider.offersAppRoles = true;
  provider.appRoles = roles;
  resetOidcCache();
  try {
    return await run();
  } finally {
    await withProviderRoles(false);
    provider.offersAppRoles = false;
    provider.appRoles = null;
    provider.refreshAnswer = "valid";
    provider.offlineAccess = true;
    resetOidcCache();
  }
}

test("back-channel logout ends the sessions of that provider session or subject only", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const sidFirst = uniqueName("sid-first");
  const sidSecond = uniqueName("sid-second");
  try {
    await data.user();
    const first = await signInAs(email, { sid: sidFirst });
    assert.equal(first.authorize.searchParams.get("scope"), "openid email profile");
    const user = await db.orm.public.User.where({ email }).firstOrThrow();
    data.ownUser(user.id);
    await signInAs(email, { sid: sidSecond });
    const sessions = () => count(db.orm.public.Session.where({ userId: user.id }));
    assert.equal(await sessions(), 2);
    const links = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).all();
    assert.deepEqual(links.map((link) => [link.sid, link.subject, link.refreshToken]).sort(), [
      [sidFirst, `sub-${email}`, null],
      [sidSecond, `sub-${email}`, null],
    ].sort());

    const forged = logoutToken({ sub: `sub-${email}` }).split(".");
    forged[2] = forged[2].split("").reverse().join("");
    for (const bad of [
      logoutToken({ sub: `sub-${email}`, aud: "another-client" }),
      logoutToken({ sub: `sub-${email}`, events: {} }),
      logoutToken({ sub: `sub-${email}`, nonce: "nonce-1" }),
      logoutToken({ sub: `sub-${email}`, jti: "" }),
      logoutToken({}),
      forged.join("."),
      "not-a-token",
    ]) {
      const res = await backchannel(bad);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    assert.equal(await sessions(), 2);

    const bySid = await backchannel(logoutToken({ sid: sidFirst }));
    assert.equal(bySid.status, 200);
    assert.equal(await sessions(), 1);
    assert.equal((await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).firstOrThrow()).sid, sidSecond);

    assert.equal((await backchannel(logoutToken({ sub: `sub-${email}` }))).status, 200);
    assert.equal(await sessions(), 0);
    assert.equal(await count(db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "sessions.revoked" })), 2);
    assert.equal((await db.orm.public.User.where({ id: user.id }).firstOrThrow()).roleId, user.roleId);
  } finally {
    await data.cleanup();
  }
});

test("revalidation ends access and clears the role when the provider refuses the refresh token", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      const signedIn = await signInAs(email);
      assert.equal(signedIn.authorize.searchParams.get("scope"), "openid email profile app_roles offline_access");
      const user = await db.orm.public.User.where({ email }).include("role").firstOrThrow();
      data.ownUser(user.id);
      assert.equal(user.role?.templateKey, "admin");
      const link = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).firstOrThrow();
      assert.ok(link.refreshToken);
      assert.equal(await revalidateSsoSessions(new Date()), 0);

      refreshGrants.clear();
      assert.equal(await revalidateSsoSessions(afterInterval()), 1);
      assert.equal(await count(db.orm.public.Session.where({ userId: user.id })), 0);
      assert.equal((await db.orm.public.User.where({ id: user.id }).firstOrThrow()).roleId, null);
      const audit = await db.orm.public.GatewayAuditLog.where({
        objectId: user.id,
        action: "user.role_synced",
        afterJson: JSON.stringify({ roleId: null }),
      }).firstOrThrow();
      assert.equal(audit.actor, "sso");
    });
  } finally {
    await data.cleanup();
  }
});

test("revalidation ends access when the provider sends no known app role anymore", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    await data.user();
    await withRolesFromProvider(["operator"], async () => {
      await signInAs(email);
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      provider.appRoles = [];
      assert.equal(await revalidateSsoSessions(afterInterval()), 1);
      assert.equal(await count(db.orm.public.Session.where({ userId: user.id })), 0);
      assert.equal((await db.orm.public.User.where({ id: user.id }).firstOrThrow()).roleId, null);
    });
  } finally {
    await data.cleanup();
  }
});

test("a demotion found at revalidation takes effect on the next request", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const jar = await cookies();
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      const signedIn = await signInAs(email);
      data.ownUser((await db.orm.public.User.where({ email }).firstOrThrow()).id);
      jar.set(SESSION_COOKIE, signedIn.res.cookies.get(SESSION_COOKIE)?.value ?? "");
      const before = await getSession();
      assert.ok(!before.error && before.permissions.includes("settings:manage"));

      provider.appRoles = ["viewer"];
      assert.equal(await revalidateSsoSessions(afterInterval()), 0);
      const after = await getSession();
      assert.ok(!after.error);
      assert.equal(after.permissions.includes("settings:manage"), false);
      assert.equal(after.permissions.includes("settings:read"), true);
      assert.equal(after.role?.templateKey, "viewer");
    });
  } finally {
    jar.delete(SESSION_COOKIE);
    await data.cleanup();
  }
});

test("an unreachable provider keeps the session and checks again later", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      await signInAs(email);
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      provider.refreshAnswer = "unavailable";
      const at = afterInterval();
      const lines = await capturedWarnings(() => revalidateSsoSessions(at));
      assert.equal(lines.result, 0);
      assert.equal(await count(db.orm.public.Session.where({ userId: user.id })), 1);
      const link = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).firstOrThrow();
      assert.equal(link.checkedAt.getTime(), at.getTime());
      assert.ok(lines.events.includes("sso.revalidate_failed"));
    });
  } finally {
    await data.cleanup();
  }
});

async function capturedWarnings<T>(run: () => Promise<T>): Promise<{ result: T; events: string[] }> {
  const events: string[] = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  const keep = (line: unknown) => {
    const event = (JSON.parse(String(line)) as { event?: string }).event;
    if (event) events.push(event);
  };
  console.error = keep;
  console.log = keep;
  console.warn = keep;
  try {
    return { result: await run(), events };
  } finally {
    Object.assign(console, original);
  }
}

async function personalCredentials(userId: string) {
  const virtualKey = uniqueName("sk-hub-person");
  const managementKey = `sk-mgmt-${uniqueName("person")}`;
  await db.orm.public.VirtualKey.create({
    userId,
    hash: digest(virtualKey),
    prefix: virtualKey.slice(-8),
    keyAlias: uniqueName("key"),
  } as never);
  await db.orm.public.ManagementKey.create({
    userId,
    name: "automation",
    prefix: managementKey.slice(0, 12),
    hash: digest(managementKey),
    permissions: ["keys:read"],
  });
  return async () => {
    const results = await Promise.allSettled([
      authenticateBearer(virtualKey),
      authenticateManagementKey(
        new Request("http://localhost:3000/api/mgmt/keys", { headers: { authorization: `Bearer ${managementKey}` } }),
      ),
      authenticateBearer(mintTryBearer(userId)),
    ]);
    return results.map((result) => result.status === "fulfilled");
  };
}

const ALL_ACCEPTED = [true, true, true];
const ALL_REFUSED = [false, false, false];

async function suspendedAt(userId: string) {
  return (await db.orm.public.User.where({ id: userId }).firstOrThrow()).credentialsSuspendedAt;
}

test("access removed at the identity provider disables personal keys until the person signs in again with a role", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const jar = await cookies();
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      await signInAs(email);
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      const accepted = await personalCredentials(user.id);
      assert.deepEqual(await accepted(), ALL_ACCEPTED);

      refreshGrants.clear();
      assert.equal(await revalidateSsoSessions(afterInterval()), 1);
      assert.ok(await suspendedAt(user.id));
      assert.deepEqual(await accepted(), ALL_REFUSED);
      assert.equal(await count(db.orm.public.VirtualKey.where({ userId: user.id, blocked: false })), 1);
      assert.equal(await count(db.orm.public.ManagementKey.where({ userId: user.id })), 1);
      const event = await db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "credentials.suspended" }).firstOrThrow();
      assert.equal(event.actor, "sso");
      await db.orm.public.GatewayAuditLog.where({ objectId: user.id, action: "user.credentials_suspended", actor: "sso" }).firstOrThrow();
      await assert.rejects(restoreOwnCredentials(sessionOf(user)), { code: "FORBIDDEN" });

      provider.appRoles = [];
      const refused = await signInAs(email);
      assert.equal(refused.location.searchParams.get("sso"), "no_role");
      assert.deepEqual(await accepted(), ALL_REFUSED);

      provider.appRoles = ["admin"];
      const again = await signInAs(email);
      jar.set(SESSION_COOKIE, again.res.cookies.get(SESSION_COOKIE)?.value ?? "");
      const session = await getSession();
      assert.ok(!session.error && session.role?.templateKey === "admin");
      assert.ok(await suspendedAt(user.id));
      assert.deepEqual(await accepted(), ALL_REFUSED);

      await restoreOwnCredentials(session);
      assert.equal(await suspendedAt(user.id), null);
      assert.deepEqual(await accepted(), ALL_ACCEPTED);
      const restored = await db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "credentials.restored" }).firstOrThrow();
      assert.equal(restored.actor, `user:${user.id}`);
    });
  } finally {
    jar.delete(SESSION_COOKIE);
    await data.cleanup();
  }
});

test("an administrator enables disabled keys again only through the explicit action", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    const manager = await data.user();
    const managing = sessionOf(manager, { permissions: ["users:read", "users:manage"] });
    await withRolesFromProvider(["operator"], async () => {
      await signInAs(email);
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      const accepted = await personalCredentials(user.id);
      provider.appRoles = [];
      assert.equal(await revalidateSsoSessions(afterInterval()), 1);
      assert.deepEqual(await accepted(), ALL_REFUSED);
      const listed = (await usersConsole(managing)).users.find((row) => row.id === user.id);
      assert.equal(listed?.credentialsSuspended, true);

      await restoreUserCredentials(managing, user.id);
      assert.equal(await suspendedAt(user.id), null);
      assert.deepEqual(await accepted(), [true, true, false]);
      const event = await db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "credentials.restored" }).firstOrThrow();
      assert.equal(event.actor, `user:${manager.id}`);
      await db.orm.public.GatewayAuditLog.where({ objectId: user.id, action: "user.credentials_restored", actor: manager.id }).firstOrThrow();
    });
  } finally {
    await data.cleanup();
  }
});

test("back-channel logout disables keys only when the identity provider no longer grants access", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      const sid = uniqueName("sid");
      await signInAs(email, { sid });
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      const accepted = await personalCredentials(user.id);
      const sessions = () => count(db.orm.public.Session.where({ userId: user.id }));

      assert.equal((await backchannel(logoutToken({ sid }))).status, 200);
      assert.equal(await sessions(), 0);
      assert.equal(await suspendedAt(user.id), null);
      assert.deepEqual(await accepted(), ALL_ACCEPTED);

      await signInAs(email);
      provider.refreshAnswer = "unavailable";
      const outage = await capturedWarnings(() => backchannel(logoutToken({ sub: `sub-${email}` })));
      assert.equal(outage.result.status, 200);
      assert.ok(outage.events.includes("sso.logout_check_failed"));
      assert.equal(await sessions(), 0);
      assert.equal(await suspendedAt(user.id), null);

      provider.refreshAnswer = "valid";
      await signInAs(email);
      provider.appRoles = [];
      assert.equal((await backchannel(logoutToken({ sub: `sub-${email}` }))).status, 200);
      assert.equal(await sessions(), 0);
      assert.ok(await suspendedAt(user.id));
      assert.equal((await db.orm.public.User.where({ id: user.id }).firstOrThrow()).roleId, null);
      assert.deepEqual(await accepted(), ALL_REFUSED);

      await db.orm.public.User.where({ id: user.id }).update({ credentialsSuspendedAt: null });
      provider.appRoles = ["admin"];
      await signInAs(email);
      refreshGrants.clear();
      assert.equal((await backchannel(logoutToken({ sub: `sub-${email}` }))).status, 200);
      assert.ok(await suspendedAt(user.id));
      assert.deepEqual(await accepted(), ALL_REFUSED);
    });
  } finally {
    await data.cleanup();
  }
});

test("24 hours without a successful check end the session while shorter outages keep it", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      await signInAs(email);
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      const accepted = await personalCredentials(user.id);
      const sessions = () => count(db.orm.public.Session.where({ userId: user.id }));
      const link = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).firstOrThrow();
      const start = link.validatedAt.getTime();
      const at = (ms: number) => new Date(start + ms);

      provider.refreshAnswer = "rate_limited";
      assert.equal((await capturedWarnings(() => revalidateSsoSessions(at(SSO_UNVERIFIED_LIMIT_MS / 2)))).result, 0);
      provider.refreshAnswer = "unavailable";
      assert.equal((await capturedWarnings(() => revalidateSsoSessions(at(SSO_UNVERIFIED_LIMIT_MS - 60_000)))).result, 0);
      assert.equal(await sessions(), 1);

      provider.refreshAnswer = "valid";
      const checked = at(SSO_UNVERIFIED_LIMIT_MS - 30_000 + SSO_REVALIDATE_INTERVAL_MS);
      assert.equal(await revalidateSsoSessions(checked), 0);
      const validated = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).firstOrThrow();
      assert.equal(validated.validatedAt.getTime(), checked.getTime());

      provider.refreshAnswer = "unavailable";
      const later = (ms: number) => new Date(checked.getTime() + ms);
      assert.equal((await capturedWarnings(() => revalidateSsoSessions(later(SSO_UNVERIFIED_LIMIT_MS - 10 * 60_000)))).result, 0);
      assert.equal(await sessions(), 1);
      assert.equal((await capturedWarnings(() => revalidateSsoSessions(later(SSO_UNVERIFIED_LIMIT_MS)))).result, 1);
      assert.equal(await sessions(), 0);

      const event = await db.orm.public.UserSecurityEvent.where({ userId: user.id, action: "sessions.unverified" }).firstOrThrow();
      assert.equal(event.actor, "sso");
      await db.orm.public.GatewayAuditLog.where({ objectId: user.id, action: "user.session_unverified", actor: "sso" }).firstOrThrow();
      const after = await db.orm.public.User.where({ id: user.id }).include("role").firstOrThrow();
      assert.equal(after.role?.templateKey, "admin");
      assert.equal(after.credentialsSuspendedAt, null);
      assert.deepEqual(await accepted(), ALL_ACCEPTED);
    });
  } finally {
    await data.cleanup();
  }
});

async function cappedSession(email: string): Promise<{ cookie: string; userId: string }> {
  const signedIn = await signInAs(email);
  const cookie = signedIn.res.cookies.get(SESSION_COOKIE)?.value ?? "";
  const owner = await db.orm.public.User.where({ email }).select("id").firstOrThrow();
  const link = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(owner.id)))
    .orderBy((row) => row.validatedAt.desc())
    .firstOrThrow();
  assert.equal(link.refreshToken, null);
  await db.orm.public.SsoSession.where({ id: link.id }).update({ validatedAt: new Date(Date.now() - SSO_UNVERIFIED_LIMIT_MS - 1_000) });
  return { cookie, userId: owner.id };
}

async function redirectTarget(run: () => Promise<unknown>): Promise<string> {
  const thrown = await run().then(
    () => null,
    (err: unknown) => err,
  );
  return String((thrown as { digest?: unknown } | null)?.digest ?? "").split(";")[2] ?? "";
}

function silentCallback(query: string, stateCookie: string, sessionCookie: string) {
  return ssoCallback(
    new NextRequest(`http://localhost:3000/sso/callback?${query}`, {
      headers: { cookie: `${OIDC_STATE_COOKIE}=${stateCookie}; ${SESSION_COOKIE}=${sessionCookie}` },
    }),
  );
}

async function silentStart() {
  const started = await ssoLogin(new NextRequest("http://localhost:3000/sso/login?prompt=none&return=%2Fkeys%3Ftab%3Dmine"));
  return {
    authorize: new URL(started.headers.get("location") ?? ""),
    stateCookie: started.cookies.get(OIDC_STATE_COOKIE)?.value ?? "",
  };
}

test("an SSO session without a refresh token goes back through the provider after 24 hours and takes the changed role", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const jar = await cookies();
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      provider.offlineAccess = false;
      resetOidcCache();
      const first = await signInAs(email);
      assert.equal(first.authorize.searchParams.get("scope"), "openid email profile app_roles");
      const user = await db.orm.public.User.where({ email }).firstOrThrow();
      data.ownUser(user.id);
      const cookie = first.res.cookies.get(SESSION_COOKIE)?.value ?? "";
      setRequestHeaders({ [REQUEST_PATH_HEADER]: "/usage?tab=keys" });
      jar.set(SESSION_COOKIE, cookie);
      const link = await db.orm.public.SsoSession.where((row) => row.session.some((session) => session.userId.eq(user.id))).firstOrThrow();
      assert.equal(link.refreshToken, null);

      await db.orm.public.SsoSession.where({ id: link.id }).update({ validatedAt: new Date(Date.now() - SSO_UNVERIFIED_LIMIT_MS + 60_000) });
      assert.equal((await getSession()).error, false);
      await db.orm.public.SsoSession.where({ id: link.id }).update({ validatedAt: new Date(Date.now() - SSO_UNVERIFIED_LIMIT_MS - 1_000) });
      const capped = await getSession();
      assert.ok(capped.error && capped.message === SSO_RECHECK);
      assert.equal(await redirectTarget(requireAuth), "/sso/login?prompt=none&return=%2Fusage%3Ftab%3Dkeys");

      provider.appRoles = ["viewer"];
      const silent = await signInAs(email, { silent: true, sessionCookie: cookie });
      assert.equal(silent.authorize.searchParams.get("prompt"), "none");
      assert.equal(`${silent.location.pathname}${silent.location.search}`, "/keys?tab=mine");
      const renewed = silent.res.cookies.get(SESSION_COOKIE)?.value ?? "";
      assert.ok(renewed && renewed !== cookie);
      assert.equal(await count(db.orm.public.Session.where({ userId: user.id })), 1);
      jar.set(SESSION_COOKIE, renewed);
      const after = await getSession();
      assert.ok(!after.error);
      assert.equal(after.role?.templateKey, "viewer");
    });
  } finally {
    jar.delete(SESSION_COOKIE);
    await data.cleanup();
  }
});

test("a silent re-check falls back to the normal sign-in page on login_required, another account, or an error", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const otherEmail = `${uniqueName("sso-other")}@example.test`;
  const fallback = "/account/login?return=%2Fkeys%3Ftab%3Dmine";
  const landing = (res: Response) => {
    const location = new URL(res.headers.get("location") ?? "");
    return `${location.pathname}${location.search}`;
  };
  try {
    await data.user();
    await withRolesFromProvider(["admin"], async () => {
      provider.offlineAccess = false;
      resetOidcCache();
      const loginRequired = await cappedSession(email);
      data.ownUser(loginRequired.userId);
      const started = await silentStart();
      assert.equal(started.authorize.searchParams.get("prompt"), "none");
      const lines = await capturedWarnings(() =>
        silentCallback(`error=login_required&state=${started.authorize.searchParams.get("state")}`, started.stateCookie, loginRequired.cookie),
      );
      assert.equal(landing(lines.result), fallback);
      assert.equal(lines.result.cookies.get(SESSION_COOKIE)?.value, "");
      assert.ok(lines.events.includes("sso.silent.fallback"));
      assert.equal(await count(db.orm.public.Session.where({ userId: loginRequired.userId })), 0);

      const otherAccount = await cappedSession(email);
      const switched = await signInAs(otherEmail, { silent: true, sessionCookie: otherAccount.cookie });
      assert.equal(landing(switched.res), fallback);
      assert.equal(switched.res.cookies.get(SESSION_COOKIE)?.value, "");
      assert.equal(await count(db.orm.public.User.where({ email: otherEmail })), 0);
      assert.equal(await count(db.orm.public.Session.where({ userId: otherAccount.userId })), 0);

      const broken = await cappedSession(email);
      const retry = await silentStart();
      const failed = await silentCallback(
        `code=${uniqueName("unknown-code")}&state=${retry.authorize.searchParams.get("state")}`,
        retry.stateCookie,
        broken.cookie,
      );
      assert.equal(landing(failed), fallback);
      assert.equal(await count(db.orm.public.Session.where({ userId: broken.userId })), 0);
    });
  } finally {
    await data.cleanup();
  }
});

test("a stale session cookie returns to the requested page after signing in again through the provider", async () => {
  const data = new TestData();
  const email = `${uniqueName("sso")}@example.test`;
  const jar = await cookies();
  const deepLink = "/usage?tab=keys&range=7d";
  try {
    await data.user();
    const first = await signInAs(email);
    const user = await db.orm.public.User.where({ email }).firstOrThrow();
    data.ownUser(user.id);
    const cookie = first.res.cookies.get(SESSION_COOKIE)?.value ?? "";
    assert.equal((await backchannel(logoutToken({ sub: `sub-${email}` }))).status, 200);

    setRequestHeaders({ [REQUEST_PATH_HEADER]: deepLink });
    jar.set(SESSION_COOKIE, cookie);
    const guard = await redirectTarget(requireAuth);
    assert.equal(guard, `/internal-api/account/expired?return=${encodeURIComponent(deepLink)}`);
    const cleared = await expiredRoute(new NextRequest(`http://localhost:3000${guard}`));
    assert.equal(cleared.cookies.get(SESSION_COOKIE)?.value, "");
    const login = new URL(cleared.headers.get("location") ?? "");
    assert.equal(login.pathname, "/account/login");
    assert.equal(login.searchParams.get("return"), deepLink);

    const again = await signInAs(email, { returnTo: login.searchParams.get("return") ?? "" });
    assert.equal(`${again.location.pathname}${again.location.search}`, deepLink);
    assert.ok(again.res.cookies.get(SESSION_COOKIE)?.value);
  } finally {
    jar.delete(SESSION_COOKIE);
    await data.cleanup();
  }
});
