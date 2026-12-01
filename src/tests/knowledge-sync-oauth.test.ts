import assert from "node:assert/strict";
import test from "node:test";
import { pkceChallenge } from "@/lib/crypto";
import { SyncError, createSyncHttp } from "@/lib/rag/sync/http";
import {
  OAUTH_PENDING_MS,
  authorizeUrl,
  connectionOfState,
  exchangeCode,
  newSignInState,
  pendingMatches,
  pendingStore,
  renewGrant,
  tokenFresh,
  withGrant,
  withPending,
  withoutPending,
} from "@/lib/rag/sync/oauth";
import type { SyncTransport } from "@/types/knowledge-sync";

const NOW = Date.parse("2026-12-01T10:00:00Z");

function codeOf(err: unknown): string {
  return err instanceof SyncError ? err.code : String(err);
}

function tokenHost(reply: (form: URLSearchParams, url: string) => Response) {
  const forms: { url: string; form: URLSearchParams }[] = [];
  const transport: SyncTransport = async (url, init) => {
    const form = new URLSearchParams(init.body ?? "");
    forms.push({ url, form });
    return reply(form, url);
  };
  return { http: createSyncHttp({ transport, internal: false, signal: new AbortController().signal, wait: async () => undefined }), forms };
}

test("authorize URLs use PKCE S256, offline access, and the registered redirect URI", () => {
  const { state, verifier } = newSignInState("conn123");
  assert.equal(connectionOfState(state), "conn123");
  const google = new URL(authorizeUrl({ provider: "google_drive", config: { clientId: "cid" }, state, verifier, redirectUri: "https://hub.example.com/cb" }));
  assert.equal(google.origin + google.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(google.searchParams.get("code_challenge"), pkceChallenge(verifier));
  assert.equal(google.searchParams.get("code_challenge_method"), "S256");
  assert.equal(google.searchParams.get("access_type"), "offline");
  assert.equal(google.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.readonly");
  assert.equal(google.searchParams.get("redirect_uri"), "https://hub.example.com/cb");
  const microsoft = new URL(authorizeUrl({ provider: "onedrive", config: { clientId: "app", tenantId: "contoso.onmicrosoft.com" }, state, verifier, redirectUri: "https://hub.example.com/cb" }));
  assert.equal(microsoft.origin + microsoft.pathname, "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize");
  assert.match(microsoft.searchParams.get("scope") ?? "", /offline_access/);
  assert.throws(() => authorizeUrl({ provider: "onedrive", config: { clientId: "app", tenantId: "evil.com/../x" }, state, verifier, redirectUri: "x" }));
});

test("a pending sign-in only matches the same state, person, session, and company within ten minutes", () => {
  const pending = withPending({ clientSecret: "s" }, { state: "c.abc", verifier: "v", userId: "u1", sessionId: "s1", orgId: "org1", storeId: "vs_1", issuedAt: NOW });
  assert.equal(pending.oauthState === "c.abc", false);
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
  assert.deepEqual(consumed, { clientSecret: "s" });
  assert.ok(!pendingMatches(consumed, base));
  assert.equal(pendingStore(consumed, "c.abc"), null);
});

test("code exchange sends the verifier and client secret and keeps the refresh token", async () => {
  const { http, forms } = tokenHost(() => Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3599 }));
  const grant = await exchangeCode(http, {
    provider: "google_drive",
    config: { clientId: "cid" },
    secret: { clientSecret: "cs" },
    code: "code-1",
    verifier: "ver",
    redirectUri: "https://hub.example.com/cb",
    now: NOW,
  });
  assert.deepEqual(grant, { accessToken: "at", refreshToken: "rt", expiresAt: NOW + 3599_000 });
  assert.equal(forms[0]!.url, "https://oauth2.googleapis.com/token");
  assert.equal(forms[0]!.form.get("code_verifier"), "ver");
  assert.equal(forms[0]!.form.get("client_secret"), "cs");
  assert.equal(forms[0]!.form.get("grant_type"), "authorization_code");
});

test("refresh rotates the refresh token, client credentials need none, and invalid_grant asks for a new sign-in", async () => {
  const rotating = tokenHost(() => Response.json({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 }));
  const secret = { clientSecret: "cs", refreshToken: "rt1", accessToken: "old", accessExpiresAt: String(NOW - 1) };
  assert.ok(!tokenFresh(secret, NOW));
  const grant = await renewGrant(rotating.http, { provider: "onedrive", config: { clientId: "app", tenantId: "t1", mode: "delegated" }, secret, now: NOW });
  assert.equal(rotating.forms[0]!.form.get("refresh_token"), "rt1");
  const next = withGrant(secret, grant);
  assert.equal(next.refreshToken, "rt2");
  assert.ok(tokenFresh(next, NOW));

  const app = tokenHost(() => Response.json({ access_token: "app-token", expires_in: 3600 }));
  const appGrant = await renewGrant(app.http, { provider: "onedrive", config: { clientId: "app", tenantId: "t1", mode: "app" }, secret: { clientSecret: "cs" }, now: NOW });
  assert.equal(app.forms[0]!.form.get("grant_type"), "client_credentials");
  assert.equal(app.forms[0]!.form.get("scope"), "https://graph.microsoft.com/.default");
  assert.equal(withGrant({ clientSecret: "cs" }, appGrant).refreshToken, undefined);

  const revoked = tokenHost(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
  await assert.rejects(
    renewGrant(revoked.http, { provider: "google_drive", config: { clientId: "c" }, secret: { clientSecret: "s", refreshToken: "dead" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
  await assert.rejects(
    renewGrant(revoked.http, { provider: "google_drive", config: { clientId: "c" }, secret: { clientSecret: "s" }, now: NOW }),
    (err) => codeOf(err) === "CONNECTION_NEEDS_AUTH",
  );
});
