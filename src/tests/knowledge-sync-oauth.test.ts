import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { X509Certificate, constants, createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "bun:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { pkceChallenge } from "@/lib/crypto";
import { createKnowledgeConnection, openSecret, sealSecret, updateKnowledgeConnection } from "@/lib/rag/sync/connections";
import { SyncError, createSyncHttp } from "@/lib/rag/sync/http";
import {
  certificateThumbprint,
  normalizeRsaKey,
  parseServiceAccount,
  signJwt,
  storedServiceAccount,
  thumbprintHeader,
} from "@/lib/rag/sync/jwt";
import {
  NEVER_EXPIRES,
  OAUTH_PENDING_MS,
  accessibleSites,
  authorizeUrl,
  confluenceSite,
  connectionOfState,
  exchangeCode,
  newSignInState,
  pendingMatches,
  pendingStore,
  pickSite,
  renewGrant,
  revokeGrant,
  tokenFresh,
  tokenTransportInternal,
  usesAuthorizationCode,
  withGrant,
  withPending,
  withoutGrant,
  withoutPending,
  type OAuthTarget,
} from "@/lib/rag/sync/oauth";
import { OAUTH_DESCRIPTORS, requestedScopes } from "@/lib/rag/sync/oauth-providers";
import type { SyncTransport } from "@/types/knowledge-sync";
import { ownerSession } from "./integration/support/database";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const REDIRECT = "https://hub.example.com/internal-api/knowledge/connections/oauth/callback";
const CERTIFICATE =
  "-----BEGIN CERTIFICATE-----\nMIIDKzCCAhOgAwIBAgIUDwKLY5oIDt/aKatL1ypbzQlmjOswDQYJKoZIhvcNAQEL\nBQAwJTEjMCEGA1UEAwwabGxtaHViLWtub3dsZWRnZS1zeW5jLXRlc3QwHhcNMjYx\nMjAxMTUwNTA1WhcNMzYxMTI4MTUwNTA1WjAlMSMwIQYDVQQDDBpsbG1odWIta25v\nd2xlZGdlLXN5bmMtdGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEB\nAMx/MfK6HgVCjBdYm/IcKqyopZLHz+oRZCv+lRxfARPgQNbn0QKYB21nNwTBB3zJ\nvzlYim9G0YAChugYD2QMfSnq2dpBBA5rlhXhP4aAYqvVempBoIG9xBfEYK9qxjoO\nrN32c5p/jQSt0UEiAlO5BE4V5kAOgz856ZNJJseRGrI1bEes9fySpYTqBgJvLWbN\niZqateAtXzWSjMUfOg1v/PKSCCk5btc4ETlwcfBI0z3a6xsdWY4y+dLzrDbskLU/\n7dF+Sb5VdirxEPyP6JJxBYeS1dSlfh+jaiHwvSa3BbIu77w7CgeNBGG1KNctHedJ\nWHPsZg4BqdSFePT++KRgsrsCAwEAAaNTMFEwHQYDVR0OBBYEFFB73+qogdeBiSgb\nd6sAC0AbjCpcMB8GA1UdIwQYMBaAFFB73+qogdeBiSgbd6sAC0AbjCpcMA8GA1Ud\nEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBALF+fyTVaz/dW9yubVBwP2oE\nMg3oUG4RQc03zXN2cnwsdxHKbE8k1aF+wZzJXFpEqV3ahOelAn2l857UXQEG4wBJ\n3gob0V2UH9dMHhHByzQHvedWK9sa6Im4KyrlqzQxqgSrTt3IZSY1ZvtFgh3lB+Za\nYCMmIKqeij69K3MppRkaluREk4ePUS2pSkapVgrPFeonW931ZsP8d9Pp4WLZ/w3Z\n0E730L6PcbOn7am179n+QJGGZyz63MgZJGA7dNWR8VfP6tJ9kQ0qIZuBpEGCgb+d\nq8PTCgN7ricPR3REgOjcjW/+ZxtZ+0Dc5Ul8fI1T3UwjHVAXWWiznKQkTC0QHUQ=\n-----END CERTIFICATE-----";
const CERTIFICATE_SHA1 = "17A79FD7232D9F9D97092B5B4D2DD4F148FBC508";
const CERTIFICATE_SHA256 = "90353FB0D2C6CDDC6B638086D96C0D6C08C213AA1F3DC1C106772D9068744E09";

type Call = { url: string; method: string; headers: Record<string, string>; body: string };

function codeOf(err: unknown): string {
  return err instanceof SyncError ? err.code : String(err);
}

function host(reply: (call: Call) => Response) {
  const calls: Call[] = [];
  const transport: SyncTransport = async (url, init) => {
    const call = { url, method: init.method, headers: init.headers, body: init.body ?? "" };
    calls.push(call);
    return reply(call);
  };
  return { http: createSyncHttp({ transport, internal: false, signal: new AbortController().signal, wait: async () => undefined }), calls };
}

function form(call: Call): URLSearchParams {
  return new URLSearchParams(call.body);
}

function json(call: Call): Record<string, unknown> {
  return JSON.parse(call.body) as Record<string, unknown>;
}

function basic(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

function target(provider: OAuthTarget["provider"], config: Record<string, unknown>, authType = "oauth"): OAuthTarget {
  return { provider, authType, config };
}

function certificateTarget(thumbprint: string) {
  return target("onedrive", { clientId: "app-id", tenantId: "t1", mode: "app", credential: "certificate", thumbprint });
}

function decodeJwt(token: string) {
  const [header, payload, signature] = token.split(".");
  return {
    header: JSON.parse(Buffer.from(header!, "base64url").toString()) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payload!, "base64url").toString()) as Record<string, unknown>,
    input: Buffer.from(`${header}.${payload}`),
    signature: Buffer.from(signature!, "base64url"),
  };
}

function rsaPair(modulusLength = 2048) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength });
  return { pem: String(privateKey.export({ type: "pkcs8", format: "pem" })), publicKey: createPublicKey(privateKey) };
}

function selfSignedCertificate({ publicKey, pem }: ReturnType<typeof rsaPair>) {
  const template = new X509Certificate(CERTIFICATE);
  const der = Buffer.from(template.raw);
  const spki = { type: "spki", format: "der" } as const;
  const original = template.publicKey.export(spki);
  const replacement = publicKey.export(spki);
  assert.equal(replacement.length, original.length);
  replacement.copy(der, der.indexOf(original));
  const sequenceHeader = 4;
  const bodyLength = der.readUInt16BE(sequenceHeader + 2);
  const signature = sign("sha256", der.subarray(sequenceHeader, 2 * sequenceHeader + bodyLength), pem);
  signature.copy(der, der.length - signature.length);
  return new X509Certificate(der);
}

const appKey = rsaPair();

const tokens =
  (extra: Record<string, unknown> = {}) =>
  () =>
    Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, ...extra });

test("every descriptor uses https endpoints and only Atlassian and Notion skip PKCE", () => {
  for (const descriptor of Object.values(OAUTH_DESCRIPTORS)) {
    const config = { clientId: "cid", tenantId: "contoso.onmicrosoft.com" };
    assert.equal(new URL(descriptor.authorizeUrl(config)).protocol, "https:", descriptor.kind);
    assert.equal(new URL(descriptor.tokenUrl(config)).protocol, "https:", descriptor.kind);
    if (descriptor.revocation) assert.equal(new URL(descriptor.revocation.url(config)).protocol, "https:", descriptor.kind);
    assert.equal(descriptor.pkce, descriptor.kind !== "atlassian" && descriptor.kind !== "notion", descriptor.kind);
  }
});

test("authorize URLs carry state, redirect URI, PKCE, default scopes, and each provider's extra parameters", () => {
  const { state, verifier } = newSignInState("conn123");
  assert.equal(connectionOfState(state), "conn123");
  const url = (t: OAuthTarget) => new URL(authorizeUrl({ target: t, state, verifier, redirectUri: REDIRECT }));

  const google = url(target("google_drive", { clientId: "cid" }));
  assert.equal(google.origin + google.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(google.searchParams.get("code_challenge"), pkceChallenge(verifier));
  assert.equal(google.searchParams.get("code_challenge_method"), "S256");
  assert.equal(google.searchParams.get("access_type"), "offline");
  assert.equal(google.searchParams.get("prompt"), "consent");
  assert.equal(google.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.readonly");
  assert.equal(google.searchParams.get("redirect_uri"), REDIRECT);
  assert.equal(google.searchParams.get("state"), state);

  const microsoft = url(target("onedrive", { clientId: "app", tenantId: "contoso.onmicrosoft.com" }));
  assert.equal(microsoft.origin + microsoft.pathname, "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize");
  assert.equal(microsoft.searchParams.get("scope"), "offline_access User.Read Files.Read.All Sites.Read.All");
  assert.throws(() => url(target("onedrive", { clientId: "app", tenantId: "evil.com/../x" })));

  const atlassian = url(target("confluence", { flavor: "cloud", clientId: "atl" }));
  assert.equal(atlassian.origin + atlassian.pathname, "https://auth.atlassian.com/authorize");
  assert.equal(atlassian.searchParams.get("audience"), "api.atlassian.com");
  assert.equal(atlassian.searchParams.get("prompt"), "consent");
  assert.equal(atlassian.searchParams.get("code_challenge"), null);
  assert.deepEqual(atlassian.searchParams.get("scope")!.split(" "), [
    "offline_access",
    "read:confluence-content.all",
    "read:confluence-content.summary",
    "read:confluence-space.summary",
    "read:confluence-user",
  ]);

  const notion = url(target("notion", { clientId: "ntn" }));
  assert.equal(notion.origin + notion.pathname, "https://api.notion.com/v1/oauth/authorize");
  assert.equal(notion.searchParams.get("owner"), "user");
  assert.equal(notion.searchParams.get("scope"), null);
  assert.equal(notion.searchParams.get("code_challenge"), null);

  const github = url(target("git", { flavor: "github", baseUrl: "https://ghe.example.com/api/v3", clientId: "gh", appType: "oauth_app" }));
  assert.equal(github.origin + github.pathname, "https://ghe.example.com/login/oauth/authorize");
  assert.equal(github.searchParams.get("scope"), "repo read:user");
  assert.equal(github.searchParams.get("code_challenge_method"), "S256");
  const githubApp = url(target("git", { flavor: "github", clientId: "Iv1.app", appType: "github_app" }));
  assert.equal(githubApp.origin + githubApp.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(githubApp.searchParams.get("scope"), null);

  const gitlab = url(target("git", { flavor: "gitlab", baseUrl: "https://git.example.com/api/v4/", clientId: "gl" }));
  assert.equal(gitlab.origin + gitlab.pathname, "https://git.example.com/oauth/authorize");
  assert.equal(gitlab.searchParams.get("scope"), "read_api");
  assert.equal(gitlab.searchParams.get("code_challenge"), pkceChallenge(verifier));
  assert.equal(url(target("git", { flavor: "gitlab", clientId: "gl" })).origin, "https://gitlab.com");
});

test("configured scopes replace the defaults while required scopes always stay", () => {
  assert.deepEqual(requestedScopes("onedrive", "oauth", { scopes: ["Files.Read", "Files.Read"] }), ["offline_access", "Files.Read"]);
  assert.deepEqual(requestedScopes("confluence", "oauth", { scopes: ["read:page:confluence"] }), ["offline_access", "read:page:confluence"]);
  assert.deepEqual(requestedScopes("git", "oauth", { flavor: "gitlab", scopes: ["read_repository", "read_user"] }), [
    "read_repository",
    "read_user",
  ]);
  assert.deepEqual(requestedScopes("git", "oauth", { flavor: "github", appType: "github_app", scopes: ["repo"] }), []);
  assert.deepEqual(requestedScopes("onedrive", "app_certificate", { scopes: ["Files.ReadWrite.All"] }), [
    "https://graph.microsoft.com/.default",
  ]);
  assert.deepEqual(requestedScopes("google_drive", "service_account", {}), ["https://www.googleapis.com/auth/drive.readonly"]);
  assert.deepEqual(requestedScopes("notion", "oauth", { scopes: ["anything"] }), []);
  assert.deepEqual(requestedScopes("git", "static", { flavor: "github" }), []);
});

test("auth modes decide which connections sign in, and only self-hosted token endpoints use the private network switch", () => {
  assert.ok(usesAuthorizationCode(target("google_drive", { clientId: "c" })));
  assert.ok(!usesAuthorizationCode(target("google_drive", { mode: "service_account" })));
  assert.ok(usesAuthorizationCode(target("onedrive", { mode: "delegated" })));
  assert.ok(!usesAuthorizationCode(target("onedrive", { mode: "app", credential: "certificate" })));
  assert.ok(usesAuthorizationCode(target("notion", {})));
  assert.ok(!usesAuthorizationCode(target("notion", {}, "static")));
  assert.ok(!usesAuthorizationCode(target("webdav", {})));
  assert.equal(tokenTransportInternal(target("git", { flavor: "gitlab" }), true), true);
  assert.equal(tokenTransportInternal(target("git", { flavor: "gitlab" }), false), false);
  assert.equal(tokenTransportInternal(target("confluence", { flavor: "cloud" }), true), false);
  assert.equal(tokenTransportInternal(target("onedrive", {}), true), false);
});

test("a pending sign-in only matches the same state, person, session, and company within ten minutes", () => {
  const pending = withPending(
    { clientSecret: "cs" },
    { state: "c.abc", verifier: "v", userId: "u1", sessionId: "s1", orgId: "org1", storeId: "vs_1", issuedAt: NOW },
  );
  assert.notEqual(pending.oauthState, "c.abc");
  const base = { state: "c.abc", userId: "u1", sessionId: "s1", orgId: "org1", now: NOW + 1000 };
  assert.ok(pendingMatches(pending, base));
  assert.ok(!pendingMatches(pending, { ...base, state: "c.abd" }));
  assert.ok(!pendingMatches(pending, { ...base, userId: "u2" }));
  assert.ok(!pendingMatches(pending, { ...base, sessionId: "s2" }));
  assert.ok(!pendingMatches(pending, { ...base, orgId: "org2" }));
  assert.ok(!pendingMatches(pending, { ...base, orgId: null }));
  assert.ok(!pendingMatches(pending, { ...base, now: NOW + OAUTH_PENDING_MS + 1 }));
  assert.equal(pendingStore(pending, "c.abc"), "vs_1");
  assert.equal(pendingStore(pending, "c.abd"), null);
  const consumed = withoutPending(pending);
  assert.deepEqual(consumed, { clientSecret: "cs" });
  assert.ok(!pendingMatches(consumed, base));
  assert.equal(pendingStore(consumed, "c.abc"), null);
});

test("Google code exchange sends the verifier and client secret in the form and keeps the refresh token", async () => {
  const { http, calls } = host(tokens({ expires_in: 3599, scope: "https://www.googleapis.com/auth/drive.readonly" }));
  const grant = await exchangeCode(http, {
    target: target("google_drive", { clientId: "cid" }),
    secret: { clientSecret: "cs" },
    code: "code-1",
    verifier: "ver",
    redirectUri: REDIRECT,
    now: NOW,
  });
  assert.deepEqual(grant, {
    accessToken: "at-1",
    refreshToken: "rt-1",
    expiresAt: NOW + 3599_000,
    refreshExpiresAt: null,
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    account: "",
  });
  assert.equal(calls[0]!.url, "https://oauth2.googleapis.com/token");
  assert.equal(calls[0]!.headers["content-type"], "application/x-www-form-urlencoded");
  const body = form(calls[0]!);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code_verifier"), "ver");
  assert.equal(body.get("client_secret"), "cs");
  assert.equal(body.get("redirect_uri"), REDIRECT);
});

test("Notion exchanges the code with Basic client authentication and a JSON body and reports the workspace", async () => {
  const { http, calls } = host(() =>
    Response.json({ access_token: "ntn-at", bot_id: "b", workspace_name: "Acme Docs", owner: { type: "user" } }),
  );
  const grant = await exchangeCode(http, {
    target: target("notion", { clientId: "ntn-client" }),
    secret: { clientSecret: "ntn-secret" },
    code: "c",
    verifier: "v",
    redirectUri: REDIRECT,
    now: NOW,
  });
  assert.equal(calls[0]!.url, "https://api.notion.com/v1/oauth/token");
  assert.equal(calls[0]!.headers.authorization, basic("ntn-client", "ntn-secret"));
  assert.equal(calls[0]!.headers["content-type"], "application/json");
  assert.deepEqual(json(calls[0]!), { grant_type: "authorization_code", code: "c", redirect_uri: REDIRECT });
  assert.equal(grant.account, "Acme Docs");
  assert.equal(grant.expiresAt, null);
  const secret = withGrant({ clientSecret: "ntn-secret" }, grant);
  assert.equal(secret.accessExpiresAt, NEVER_EXPIRES);
  assert.ok(tokenFresh(secret, NOW + 400 * 24 * 3600_000));
});

test("Atlassian exchanges with a JSON body, rotates refresh tokens, and a 403 invalid_grant asks for a new sign-in", async () => {
  const atlassian = target("confluence", { flavor: "cloud", clientId: "atl" });
  const exchange = host(tokens({ scope: "read:confluence-user offline_access" }));
  await exchangeCode(exchange.http, {
    target: atlassian,
    secret: { clientSecret: "atl-secret" },
    code: "c",
    verifier: "v",
    redirectUri: REDIRECT,
    now: NOW,
  });
  assert.equal(exchange.calls[0]!.url, "https://auth.atlassian.com/oauth/token");
  assert.deepEqual(json(exchange.calls[0]!), {
    grant_type: "authorization_code",
    code: "c",
    redirect_uri: REDIRECT,
    client_id: "atl",
    client_secret: "atl-secret",
  });

  const rotate = host(() => Response.json({ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 }));
  const grant = await renewGrant(rotate.http, { target: atlassian, secret: { clientSecret: "atl-secret", refreshToken: "rt-1" }, now: NOW });
  assert.deepEqual(json(rotate.calls[0]!), {
    grant_type: "refresh_token",
    refresh_token: "rt-1",
    client_id: "atl",
    client_secret: "atl-secret",
  });
  assert.equal(withGrant({ refreshToken: "rt-1" }, grant).refreshToken, "rt-2");

  const refused = host(() => Response.json({ error: "invalid_grant", error_description: "Unknown or invalid refresh token." }, { status: 403 }));
  await assert.rejects(
    renewGrant(refused.http, { target: atlassian, secret: { clientSecret: "s", refreshToken: "rt-2" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
});

test("GitHub reads comma scopes, keeps expiring user tokens with their refresh expiry, and treats a 200 error body as a failed grant", async () => {
  const github = target("git", { flavor: "github", clientId: "Iv1.app", appType: "github_app" });
  const exchange = host(() =>
    Response.json({
      access_token: "ghu_1",
      refresh_token: "ghr_1",
      expires_in: 28800,
      refresh_token_expires_in: 15811200,
      scope: "",
      token_type: "bearer",
    }),
  );
  const grant = await exchangeCode(exchange.http, {
    target: github,
    secret: { clientSecret: "gh-secret" },
    code: "c",
    verifier: "v",
    redirectUri: REDIRECT,
    now: NOW,
  });
  assert.equal(exchange.calls[0]!.url, "https://github.com/login/oauth/access_token");
  assert.equal(exchange.calls[0]!.headers.accept, "application/json");
  assert.equal(form(exchange.calls[0]!).get("code_verifier"), "v");
  assert.equal(grant.refreshExpiresAt, NOW + 15811200_000);
  assert.equal(withGrant({}, grant).refreshExpiresAt, String(NOW + 15811200_000));

  const classic = host(() => Response.json({ access_token: "gho_1", scope: "repo,read:user", token_type: "bearer" }));
  const lasting = await exchangeCode(classic.http, {
    target: target("git", { flavor: "github", clientId: "c", appType: "oauth_app" }),
    secret: { clientSecret: "s" },
    code: "c",
    verifier: "v",
    redirectUri: REDIRECT,
    now: NOW,
  });
  assert.deepEqual(lasting.scopes, ["repo", "read:user"]);
  assert.equal(lasting.expiresAt, null);

  const bad = host(() => Response.json({ error: "bad_refresh_token" }));
  await assert.rejects(
    renewGrant(bad.http, { target: github, secret: { clientSecret: "s", refreshToken: "ghr_1" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
  const wrongCode = host(() => Response.json({ error: "bad_verification_code" }));
  await assert.rejects(
    exchangeCode(wrongCode.http, { target: github, secret: { clientSecret: "s" }, code: "x", verifier: "v", redirectUri: REDIRECT, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
});

test("GitLab sends the redirect URI on refresh and Microsoft repeats the delegated scopes", async () => {
  const gitlab = host(tokens());
  await renewGrant(gitlab.http, {
    target: target("git", { flavor: "gitlab", baseUrl: "https://git.example.com", clientId: "gl" }),
    secret: { clientSecret: "gl-secret", refreshToken: "rt" },
    now: NOW,
    redirectUri: REDIRECT,
  });
  assert.equal(gitlab.calls[0]!.url, "https://git.example.com/oauth/token");
  const body = form(gitlab.calls[0]!);
  assert.equal(body.get("redirect_uri"), REDIRECT);
  assert.equal(body.get("client_secret"), "gl-secret");
  assert.equal(body.get("scope"), null);

  const microsoft = host(tokens());
  const secret = { clientSecret: "cs", refreshToken: "rt1", accessToken: "old", accessExpiresAt: String(NOW - 1) };
  assert.ok(!tokenFresh(secret, NOW));
  const grant = await renewGrant(microsoft.http, {
    target: target("onedrive", { clientId: "app", tenantId: "t1", mode: "delegated" }),
    secret,
    now: NOW,
  });
  assert.equal(form(microsoft.calls[0]!).get("refresh_token"), "rt1");
  assert.equal(form(microsoft.calls[0]!).get("scope"), "offline_access User.Read Files.Read.All Sites.Read.All");
  assert.ok(tokenFresh(withGrant(secret, grant), NOW));

  const missing = host(tokens());
  await assert.rejects(
    renewGrant(missing.http, { target: target("google_drive", { clientId: "c" }), secret: { clientSecret: "s" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
  assert.equal(missing.calls.length, 0);
});

test("Microsoft app-only mode defaults to a client secret", async () => {
  const app = host(() => Response.json({ access_token: "app-at", expires_in: 3600 }));
  const appGrant = await renewGrant(app.http, {
    target: target("onedrive", { clientId: "app", tenantId: "t1", mode: "app" }),
    secret: { clientSecret: "cs" },
    now: NOW,
  });
  assert.equal(form(app.calls[0]!).get("grant_type"), "client_credentials");
  assert.equal(form(app.calls[0]!).get("scope"), "https://graph.microsoft.com/.default");
  assert.equal(form(app.calls[0]!).get("client_secret"), "cs");
  assert.equal(form(app.calls[0]!).get("client_assertion"), null);
  assert.equal(withGrant({ clientSecret: "cs" }, appGrant).refreshToken, undefined);
});

test("OneDrive sends a PS256 client assertion with the SHA-256 certificate thumbprint and a 32-byte salt", async () => {
  const cert = selfSignedCertificate(appKey);
  const thumbprint = certificateThumbprint(cert.toString(), { privateKey: appKey.pem, thumbprint: "" });
  const { http, calls } = host(() => Response.json({ access_token: "cert-at", expires_in: 3600 }));
  await renewGrant(http, { target: certificateTarget(thumbprint), secret: { privateKey: appKey.pem }, now: NOW });
  assert.equal(calls.length, 1);
  const body = form(calls[0]!);
  assert.equal(calls[0]!.url, "https://login.microsoftonline.com/t1/oauth2/v2.0/token");
  assert.equal(body.get("grant_type"), "client_credentials");
  assert.equal(body.get("scope"), "https://graph.microsoft.com/.default");
  assert.equal(body.get("client_id"), "app-id");
  assert.equal(body.get("client_secret"), null);
  assert.equal(body.get("client_assertion_type"), "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
  const jwt = decodeJwt(body.get("client_assertion")!);
  assert.deepEqual(jwt.header, { alg: "PS256", typ: "JWT", "x5t#S256": createHash("sha256").update(cert.raw).digest("base64url") });
  assert.equal(jwt.payload.aud, "https://login.microsoftonline.com/t1/oauth2/v2.0/token");
  assert.equal(jwt.payload.iss, "app-id");
  assert.equal(jwt.payload.sub, "app-id");
  assert.equal(jwt.payload.iat, NOW / 1000);
  assert.equal(jwt.payload.nbf, NOW / 1000);
  assert.equal(jwt.payload.exp, NOW / 1000 + 600);
  assert.match(String(jwt.payload.jti), /^[0-9a-f-]{36}$/);
  assert.ok(verify("sha256", jwt.input, { key: cert.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, jwt.signature));
});

test("OneDrive keeps RS256 and x5t for a stored SHA-1 thumbprint without a certificate", async () => {
  const { pem, publicKey } = appKey;
  const { http, calls } = host(tokens());
  await renewGrant(http, { target: certificateTarget(CERTIFICATE_SHA1), secret: { privateKey: pem }, now: NOW });
  const jwt = decodeJwt(form(calls[0]!).get("client_assertion")!);
  assert.deepEqual(jwt.header, { alg: "RS256", typ: "JWT", x5t: Buffer.from(CERTIFICATE_SHA1, "hex").toString("base64url") });
  assert.ok(verify("sha256", jwt.input, { key: publicKey, padding: constants.RSA_PKCS1_PADDING }, jwt.signature));
});

test("OneDrive does not retry a rejected PS256 assertion with another credential", async () => {
  const { pem } = appKey;
  const { http, calls } = host(() => Response.json({ error: "invalid_client" }, { status: 401 }));
  await assert.rejects(
    renewGrant(http, { target: certificateTarget(CERTIFICATE_SHA256), secret: { privateKey: pem, clientSecret: "unused" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
  assert.equal(calls.length, 1);
  const body = form(calls[0]!);
  assert.equal(body.get("client_secret"), null);
  assert.equal(decodeJwt(body.get("client_assertion")!).header.alg, "PS256");
});

test("OneDrive rejects missing or malformed certificate credentials before sending a token request", async () => {
  const { http, calls } = host(tokens());
  for (const thumbprint of ["", "00", "GG".repeat(20), "GG".repeat(32), CERTIFICATE_SHA256.slice(1), `${CERTIFICATE_SHA256}00`]) {
    assert.throws(() => thumbprintHeader(thumbprint), /CONNECTION_KEY_INVALID/);
    await assert.rejects(
      renewGrant(http, { target: certificateTarget(thumbprint), secret: { privateKey: appKey.pem }, now: NOW }),
      (err) => codeOf(err) === "CONNECTION_REJECTED",
    );
  }
  for (const privateKey of ["", "invalid", rsaPair(1024).pem]) {
    await assert.rejects(
      renewGrant(http, { target: certificateTarget(CERTIFICATE_SHA256), secret: { privateKey }, now: NOW }),
      (err) => codeOf(err) === "CONNECTION_REJECTED",
    );
  }
  assert.equal(calls.length, 0);
});

test("OneDrive refuses weak PS256 keys before creating or upgrading a saved connection", async () => {
  const privateKey = rsaPair(1024).pem;
  const config = { tenantId: "contoso.onmicrosoft.com", clientId: "app", thumbprint: CERTIFICATE_SHA256 };
  const base = { name: "SharePoint", authMode: "app_certificate", config };
  const original = {
    id: "legacy",
    orgId: null,
    provider: "onedrive",
    authType: "static",
    config: { ...config, mode: "app", credential: "certificate", thumbprint: CERTIFICATE_SHA1 },
    sealedSecret: sealSecret({ privateKey, accessToken: "retained" }),
  };
  recordedDb.reset({
    VectorStore: { first: () => ({ id: "store", orgId: null }) },
    KnowledgeConnection: { first: () => original },
  });
  const principal = await ownerSession();
  await assert.rejects(
    runAsPrincipal(principal, () => createKnowledgeConnection({ ...base, provider: "onedrive", storeId: "store", secret: { privateKey } })),
    /CONNECTION_KEY_INVALID/,
  );
  await assert.rejects(
    runAsPrincipal(principal, () => updateKnowledgeConnection({ ...base, id: original.id })),
    /CONNECTION_KEY_INVALID/,
  );
  assert.equal(recordedDb.called("KnowledgeConnection", "create").length, 0);
  assert.equal(recordedDb.called("KnowledgeConnection", "updateAndCount").length, 0);
});

test("renaming a legacy OneDrive connection keeps the grant and upgrading the thumbprint clears only the grant", async () => {
  const config = { tenantId: "contoso.onmicrosoft.com", clientId: "app" };
  const edit = { id: "legacy", name: "SharePoint", authMode: "app_certificate", config };
  const secret = { privateKey: appKey.pem, accessToken: "retained", accessExpiresAt: String(NOW + 3600000) };
  const row = {
    id: edit.id,
    orgId: null,
    provider: "onedrive",
    authType: "static",
    createdAt: new Date(NOW),
    config: { ...config, mode: "app", credential: "certificate", thumbprint: CERTIFICATE_SHA1 },
    sealedSecret: sealSecret(secret),
    status: "connected",
    expiresAt: new Date(NOW + 3600000),
  };
  recordedDb.reset({
    KnowledgeConnection: {
      first: () => row,
      firstOrThrow: () => row,
      updateAndCount: ({ data }) => {
        Object.assign(row, data);
        return 1;
      },
    },
  });
  const principal = await ownerSession();
  const renamed = await runAsPrincipal(principal, () => updateKnowledgeConnection(edit));
  assert.equal(renamed.connection.config.thumbprint, CERTIFICATE_SHA1);
  assert.equal(renamed.connection.status, "connected");
  assert.deepEqual(openSecret(row.sealedSecret), secret);
  const upgraded = await runAsPrincipal(principal, () =>
    updateKnowledgeConnection({ ...edit, config: { ...config, thumbprint: CERTIFICATE_SHA256.toLowerCase() } }),
  );
  assert.equal(upgraded.connection.config.thumbprint, CERTIFICATE_SHA256);
  assert.equal(upgraded.connection.status, "unverified");
  assert.equal(upgraded.connection.expiresAt, null);
  assert.deepEqual(openSecret(row.sealedSecret), { privateKey: appKey.pem });
  assert.ok(!JSON.stringify(upgraded).includes("PRIVATE KEY"));
});

test("OneDrive prefers SHA-256 only when a bundled certificate matches the signing key and any supplied thumbprint", () => {
  const cert = selfSignedCertificate(appKey);
  const bundle = `${appKey.pem}\n${cert.toString()}`;
  const sha256 = createHash("sha256").update(cert.raw).digest("hex").toUpperCase();
  const legacy = cert.fingerprint.replace(/:/g, "");
  const resolve = (thumbprint: string) => certificateThumbprint(bundle, { privateKey: appKey.pem, thumbprint });
  assert.equal(resolve(""), sha256);
  assert.equal(resolve(legacy), sha256);
  assert.equal(resolve(sha256), sha256);
  assert.equal(resolve(CERTIFICATE_SHA1), "");
  assert.equal(resolve(CERTIFICATE_SHA256), "");
  assert.equal(certificateThumbprint(CERTIFICATE, { privateKey: appKey.pem, thumbprint: CERTIFICATE_SHA1 }), "");
});

test("JWT signing rejects unsupported algorithms, token types, and inconsistent thumbprint headers", () => {
  const x5t = Buffer.from(CERTIFICATE_SHA1, "hex").toString("base64url");
  const sha256 = Buffer.from(CERTIFICATE_SHA256, "hex").toString("base64url");
  const invalid: Record<string, string>[] = [
    { alg: "none" },
    { typ: "other" },
    { alg: "PS256", x5t },
    { alg: "RS256", "x5t#S256": sha256 },
    { alg: "PS256", "x5t#S256": x5t },
    { alg: "PS256", "x5t#S256": `${sha256}=` },
    { alg: "RS256", x5t: sha256 },
  ];
  for (const header of invalid) assert.throws(() => signJwt(header, {}, appKey.pem), /CONNECTION_KEY_INVALID/);
});

test("certificate keys are normalized, wrong keys are refused, and a bundled certificate gives the thumbprint", () => {
  const { pem } = rsaPair();
  const escaped = pem.replace(/\n/g, "\\n");
  assert.equal(normalizeRsaKey(escaped), pem);
  assert.equal(normalizeRsaKey(`${pem}\n${CERTIFICATE}`), pem);
  assert.equal(normalizeRsaKey(CERTIFICATE), null);
  assert.equal(normalizeRsaKey("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"), null);
  const ec = String(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }));
  assert.equal(normalizeRsaKey(ec), null);
  assert.throws(() => signJwt({ alg: "PS256" }, {}, ec), /CONNECTION_KEY_INVALID/);
  assert.equal(certificateThumbprint(`${pem}\n${CERTIFICATE}`), CERTIFICATE_SHA256);
  assert.equal(certificateThumbprint(CERTIFICATE.replace("MIID", "MIID!")), "");
  assert.equal(certificateThumbprint("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----"), "");
  assert.equal(certificateThumbprint(pem), "");
});

test("a Google service account signs a JWT bearer grant for the fixed token endpoint, optionally as a delegated person", async () => {
  const { pem, publicKey } = rsaPair();
  const raw = JSON.stringify({
    type: "service_account",
    client_email: "sync@proj.iam.gserviceaccount.com",
    private_key: pem,
    private_key_id: "abc123",
    token_uri: "https://attacker.example.net/token",
  });
  const key = parseServiceAccount(raw)!;
  assert.equal(key.clientEmail, "sync@proj.iam.gserviceaccount.com");
  assert.equal(parseServiceAccount(JSON.stringify({ type: "authorized_user", client_email: "a@b.c", private_key: pem })), null);
  assert.equal(parseServiceAccount("not json"), null);
  assert.ok(!storedServiceAccount(key).includes("attacker"));

  const google = host(() => Response.json({ access_token: "sa-at", expires_in: 3600 }));
  const grant = await renewGrant(google.http, {
    target: target("google_drive", { mode: "service_account", subject: "drive-admin@example.test" }),
    secret: { serviceAccountKey: storedServiceAccount(key) },
    now: NOW,
  });
  assert.equal(grant.accessToken, "sa-at");
  assert.equal(google.calls[0]!.url, "https://oauth2.googleapis.com/token");
  const body = form(google.calls[0]!);
  assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const jwt = decodeJwt(body.get("assertion")!);
  assert.deepEqual(jwt.header, { alg: "RS256", typ: "JWT", kid: "abc123" });
  assert.deepEqual(jwt.payload, {
    iss: "sync@proj.iam.gserviceaccount.com",
    scope: "https://www.googleapis.com/auth/drive.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: NOW / 1000,
    exp: NOW / 1000 + 3600,
    sub: "drive-admin@example.test",
  });
  assert.ok(verify("sha256", jwt.input, { key: publicKey, padding: constants.RSA_PKCS1_PADDING }, jwt.signature));

  const unsigned = host(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
  await assert.rejects(
    renewGrant(unsigned.http, { target: target("google_drive", { mode: "service_account" }), secret: { serviceAccountKey: "{}" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_REJECTED",
  );
  assert.equal(unsigned.calls.length, 0);
});

test("revocation follows each provider's endpoint, token choice, and client authentication", async () => {
  const signedIn = { clientSecret: "cs", accessToken: "at", refreshToken: "rt", accessExpiresAt: String(NOW + 3600_000) };

  const google = host(() => new Response(null, { status: 200 }));
  assert.equal(await revokeGrant(google.http, { target: target("google_drive", { clientId: "cid" }), secret: signedIn }), "revoked");
  assert.equal(google.calls[0]!.url, "https://oauth2.googleapis.com/revoke");
  assert.equal(google.calls[0]!.method, "POST");
  assert.deepEqual(Object.fromEntries(form(google.calls[0]!)), { token: "rt" });

  const github = host(() => new Response(null, { status: 204 }));
  assert.equal(
    await revokeGrant(github.http, {
      target: target("git", { flavor: "github", baseUrl: "https://ghe.example.com", clientId: "gh id" }),
      secret: signedIn,
    }),
    "revoked",
  );
  assert.equal(github.calls[0]!.url, "https://ghe.example.com/api/v3/applications/gh%20id/grant");
  assert.equal(github.calls[0]!.method, "DELETE");
  assert.equal(github.calls[0]!.headers.authorization, basic("gh id", "cs"));
  assert.deepEqual(json(github.calls[0]!), { access_token: "at" });
  const githubCom = host(() => new Response(null, { status: 204 }));
  await revokeGrant(githubCom.http, { target: target("git", { flavor: "github", clientId: "gh" }), secret: signedIn });
  assert.equal(githubCom.calls[0]!.url, "https://api.github.com/applications/gh/grant");

  const gitlab = host(() => Response.json({}));
  assert.equal(
    await revokeGrant(gitlab.http, {
      target: target("git", { flavor: "gitlab", baseUrl: "https://git.example.com/api/v4", clientId: "gl" }),
      secret: signedIn,
    }),
    "revoked",
  );
  assert.equal(gitlab.calls[0]!.url, "https://git.example.com/oauth/revoke");
  assert.deepEqual(Object.fromEntries(form(gitlab.calls[0]!)), {
    token: "rt",
    token_type_hint: "refresh_token",
    client_id: "gl",
    client_secret: "cs",
  });

  const notion = host(() => Response.json({}));
  assert.equal(
    await revokeGrant(notion.http, {
      target: target("notion", { clientId: "ntn" }),
      secret: { clientSecret: "cs", accessToken: "ntn-at", accessExpiresAt: NEVER_EXPIRES },
    }),
    "revoked",
  );
  assert.equal(notion.calls[0]!.url, "https://api.notion.com/v1/oauth/revoke");
  assert.equal(notion.calls[0]!.headers.authorization, basic("ntn", "cs"));
  assert.deepEqual(json(notion.calls[0]!), { token: "ntn-at" });

  const none = host(() => Response.json({}));
  assert.equal(
    await revokeGrant(none.http, { target: target("confluence", { flavor: "cloud", clientId: "a" }), secret: signedIn }),
    "unsupported",
  );
  assert.equal(await revokeGrant(none.http, { target: target("onedrive", { clientId: "a", tenantId: "t" }), secret: signedIn }), "unsupported");
  assert.equal(
    await revokeGrant(none.http, { target: target("onedrive", { clientId: "a", tenantId: "t", mode: "app" }), secret: { clientSecret: "cs" } }),
    "unsupported",
  );
  assert.equal(await revokeGrant(none.http, { target: target("google_drive", { clientId: "cid" }), secret: { clientSecret: "cs" } }), "none");
  assert.equal(none.calls.length, 0);

  const failing = host(() => new Response("nope", { status: 400 }));
  assert.equal(await revokeGrant(failing.http, { target: target("google_drive", { clientId: "cid" }), secret: signedIn }), "failed");
  const unreachable = createSyncHttp({
    transport: async () => Promise.reject(new Error("down")),
    internal: false,
    signal: new AbortController().signal,
    wait: async () => undefined,
  });
  assert.equal(await revokeGrant(unreachable, { target: target("google_drive", { clientId: "cid" }), secret: signedIn }), "failed");

  const cleared = withoutGrant({ ...signedIn, refreshExpiresAt: "1", oauthState: "x" });
  assert.deepEqual(cleared, { clientSecret: "cs" });
});

test("accessible Atlassian resources become Confluence sites, and a single or preferred site is picked automatically", async () => {
  const resources = [
    {
      id: "11111111-aaaa-bbbb-cccc-000000000001",
      url: "https://acme.atlassian.net",
      name: "Acme",
      scopes: ["read:confluence-user", "offline_access"],
    },
    {
      id: "11111111-aaaa-bbbb-cccc-000000000002",
      url: "https://acme-eu.atlassian.net/",
      name: "Acme EU",
      scopes: ["read:confluence-content.all"],
    },
    { id: "11111111-aaaa-bbbb-cccc-000000000003", url: "https://jira-only.atlassian.net", name: "Jira", scopes: ["read:jira-work"] },
    { id: "../evil", url: "https://x.atlassian.net", name: "Bad id", scopes: [] },
    { id: "11111111-aaaa-bbbb-cccc-000000000004", url: "http://plain.example.com", name: "Plain", scopes: [] },
  ];
  const { http, calls } = host(() => Response.json(resources));
  const sites = await accessibleSites(http, "at-1");
  assert.equal(calls[0]!.url, "https://api.atlassian.com/oauth/token/accessible-resources");
  assert.equal(calls[0]!.headers.authorization, "Bearer at-1");
  assert.deepEqual(
    sites.map((site) => site.url),
    ["https://acme.atlassian.net", "https://acme-eu.atlassian.net"],
  );
  assert.equal(pickSite(sites, ""), null);
  assert.equal(pickSite(sites, "https://acme-eu.atlassian.net/wiki")!.name, "Acme EU");
  assert.equal(pickSite(sites, "https://other.atlassian.net"), null);
  assert.equal(pickSite([sites[0]!], "")!.id, "11111111-aaaa-bbbb-cccc-000000000001");
  assert.equal(confluenceSite({ id: "x", url: "javascript:alert(1)" }), null);
});
