import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, test } from "node:test";
import db from "@/lib/db/prisma";
import { containsPattern, prefixPattern } from "@/lib/db/like";
import { pkceChallenge } from "@/lib/crypto";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { gateRequest } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { approveConsent, denyConsent, loadConsent } from "@/lib/oauth/authorize";
import { resolveClient } from "@/lib/oauth/clients";
import { purgeOAuthRecords } from "@/lib/oauth/cleanup";
import { OAuthError } from "@/lib/oauth/errors";
import { listOwnGrants, loadOAuthAdmin, revokeGrantAsAdmin, revokeOAuthClient, revokeOwnGrant, saveOAuthSettings, setCompanyOAuthApps } from "@/lib/oauth/grants";
import { OAUTH_SETTINGS_KEY } from "@/lib/oauth/settings";
import type { Row } from "@/lib/db/types";
import type { McpFetch } from "@/types/mcp";
import type { AuthenticatedSession } from "@/types/auth";
import { closeDatabase } from "./support/database";
import { preserveSetting, sessionOf, TestData } from "./support/fixtures";

const APP = "http://localhost:3000";
const HUB = `${APP}/api/v1/mcp`;
const REDIRECT = "http://127.0.0.1:43123/callback";

const data = new TestData();
let address = 0;

function clientAddress(): string {
  address += 1;
  return `203.0.113.${address}`;
}
const clientIds: string[] = [];
const serverIds: string[] = [];

afterEach(async () => {
  if (serverIds.length) await db.orm.public.McpServer.where((row) => row.id.in(serverIds.splice(0))).deleteAndCount();
  if (clientIds.length) await db.orm.public.OAuthClient.where((row) => row.id.in(clientIds.splice(0))).deleteAndCount();
  await db.orm.public.GatewayAuditLog.where((row) => row.action.like(prefixPattern("oauth."))).deleteAndCount();
  await data.cleanup();
});

after(async () => {
  await closeDatabase();
});

function verifier(): string {
  return randomBytes(48).toString("base64url");
}

function form(values: Record<string, string>): Request {
  return new Request(`${APP}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  });
}

async function register(redirectUris = [REDIRECT], name = "Test App"): Promise<string> {
  const { POST } = await import("@/app/oauth/register/route");
  const res = await POST(
    new Request(`${APP}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": clientAddress() },
      body: JSON.stringify({ client_name: name, redirect_uris: redirectUris, token_endpoint_auth_method: "client_secret_post" }),
    }),
  );
  assert.equal(res.status, 201);
  const body = (await res.json()) as { client_id: string; token_endpoint_auth_method: string; redirect_uris: string[] };
  assert.equal(body.token_endpoint_auth_method, "none");
  assert.deepEqual(body.redirect_uris, redirectUris);
  clientIds.push(body.client_id);
  return body.client_id;
}

async function authorize(params: Record<string, string>): Promise<Response> {
  const { GET } = await import("@/app/oauth/authorize/route");
  const url = new URL(`${APP}/oauth/authorize`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return GET(new Request(url, { headers: { "x-forwarded-for": clientAddress() } }));
}

async function consentHandle(clientId: string, challenge: string, extra: Record<string, string> = {}): Promise<string> {
  const res = await authorize({
    response_type: "code",
    client_id: clientId,
    redirect_uri: "http://127.0.0.1:50999/callback",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: HUB,
    state: "st-1",
    ...extra,
  });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location") ?? "");
  assert.equal(location.pathname, "/oauth/consent");
  return location.searchParams.get("request") ?? "";
}

async function token(values: Record<string, string>) {
  const { POST } = await import("@/app/oauth/token/route");
  const res = await POST(form(values));
  return { res, body: (await res.json()) as Record<string, unknown> };
}

async function issue(session: AuthenticatedSession, clientId: string, keyId: string, options: { readOnly?: boolean } = {}) {
  const proof = verifier();
  const request = await consentHandle(clientId, pkceChallenge(proof));
  const decision = await runAsPrincipal(session, () => approveConsent({ request, keyId, readOnly: options.readOnly ?? false }));
  const back = new URL(decision.redirect);
  assert.equal(back.searchParams.get("state"), "st-1");
  assert.equal(back.searchParams.get("iss"), APP);
  const exchanged = await token({
    grant_type: "authorization_code",
    code: back.searchParams.get("code") ?? "",
    redirect_uri: "http://127.0.0.1:50999/callback",
    code_verifier: proof,
    client_id: clientId,
    resource: HUB,
  });
  assert.equal(exchanged.res.status, 200, JSON.stringify(exchanged.body));
  assert.equal(exchanged.res.headers.get("cache-control"), "no-store");
  return exchanged.body as { access_token: string; refresh_token: string; scope: string; expires_in: number };
}

async function mcp(path: "/api/v1/mcp" | "/api/v1/integrations/mcp", auth: string | null, body: Record<string, unknown> = { method: "tools/list" }) {
  const route = path === "/api/v1/mcp" ? await import("@/app/api/v1/mcp/route") : await import("@/app/api/v1/integrations/mcp/route");
  return route.POST(
    new Request(`${APP}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    }),
  );
}

async function person(): Promise<{ user: Row<"User">; session: AuthenticatedSession; keyId: string }> {
  const user = await data.user();
  const key = await data.key({ userId: user.id });
  return { user, session: sessionOf(user, { permissions: ["keys:manage", "mcp:read"] }), keyId: key.id };
}

test("a self-registered client gets consent, calls the MCP endpoint, rotates its refresh token, and is revoked", async () => {
  const { user, session, keyId } = await person();
  const clientId = await register();
  const proof = verifier();
  const request = await consentHandle(clientId, pkceChallenge(proof));
  const view = await runAsPrincipal(session, () => loadConsent({ request }));
  assert.equal(view.client.name, "Test App");
  assert.equal(view.client.loopback, true);
  assert.equal(view.resource, "hub");
  assert.deepEqual(view.scopes, ["mcp:read", "mcp:write"]);
  assert.ok(view.keys.some((key) => key.id === keyId));

  const stranger = await data.user();
  const strangerKey = await data.key({ userId: stranger.id });
  await assert.rejects(
    runAsPrincipal(session, () => approveConsent({ request, keyId: strangerKey.id })),
    (err) => err instanceof Error && err.message === "OAUTH_KEY_NOT_ALLOWED",
  );

  const decision = await runAsPrincipal(session, () => approveConsent({ request, keyId }));
  const code = new URL(decision.redirect).searchParams.get("code") ?? "";
  await assert.rejects(
    runAsPrincipal(session, () => approveConsent({ request, keyId })),
    (err) => err instanceof Error && err.message === "OAUTH_REQUEST_INVALID",
  );
  const wrongVerifier = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: "http://127.0.0.1:50999/callback",
    code_verifier: verifier(),
    client_id: clientId,
  });
  assert.equal(wrongVerifier.res.status, 400);
  assert.equal(wrongVerifier.body.error, "invalid_grant");
  const exchanged = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: "http://127.0.0.1:50999/callback",
    code_verifier: proof,
    client_id: clientId,
  });
  assert.equal(exchanged.res.status, 200);
  const tokens = exchanged.body as { access_token: string; refresh_token: string; token_type: string; scope: string };
  assert.match(tokens.access_token, /^lha_[A-Za-z0-9_-]{43}$/);
  assert.match(tokens.refresh_token, /^lhr_[A-Za-z0-9_-]{43}$/);
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.scope, "mcp:read mcp:write");
  const stored = await db.orm.public.OAuthToken.where({ kind: "access" }).where((row) => row.grant.some({ userId: user.id })).all();
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0]!.hash, tokens.access_token);

  const listed = await mcp("/api/v1/mcp", tokens.access_token);
  assert.equal(listed.status, 200);
  assert.deepEqual(((await listed.json()) as { result: { tools: unknown[] } }).result.tools, []);

  await assert.rejects(
    gateRequest(new Request(`${APP}/api/v1/chat/completions`, { headers: { authorization: `Bearer ${tokens.access_token}` } })),
    (err) => err instanceof GateError && err.status === 401 && /MCP endpoints/.test(err.message),
  );
  const otherResource = await mcp("/api/v1/integrations/mcp", tokens.access_token);
  assert.equal(otherResource.status, 401);
  assert.match(otherResource.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  assert.match(otherResource.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/api\/v1\/integrations\/mcp/);

  const missing = await mcp("/api/v1/mcp", null);
  assert.equal(missing.status, 401);
  assert.equal(
    missing.headers.get("www-authenticate"),
    `Bearer resource_metadata="${APP}/.well-known/oauth-protected-resource/api/v1/mcp", scope="mcp:read mcp:write"`,
  );

  const refreshed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(refreshed.res.status, 200);
  const next = refreshed.body as { access_token: string; refresh_token: string };
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await mcp("/api/v1/mcp", next.access_token)).status, 200);

  const reused = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(reused.res.status, 400);
  assert.equal(reused.body.error, "invalid_grant");
  assert.equal((await mcp("/api/v1/mcp", next.access_token)).status, 401);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: clientId })).res.status, 400);
  assert.equal((await db.orm.public.GatewayAuditLog.where({ action: "oauth.family_revoke" }).where((row) => row.beforeJson.like(containsPattern(user.id))).all()).length, 1);

  const second = await issue(session, clientId, keyId);
  const { POST: revoke } = await import("@/app/oauth/revoke/route");
  const revoked = await revoke(
    new Request(`${APP}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: second.refresh_token, token_type_hint: "refresh_token", client_id: clientId }).toString(),
    }),
  );
  assert.equal(revoked.status, 200);
  assert.equal((await mcp("/api/v1/mcp", second.access_token)).status, 401);
  assert.equal((await runAsPrincipal(session, () => listOwnGrants())).grants.length, 0);
});

test("an authorization code works once even when two exchanges race, and reuse revokes the grant", async () => {
  const { session, keyId } = await person();
  const clientId = await register();
  const proof = verifier();
  const request = await consentHandle(clientId, pkceChallenge(proof));
  const decision = await runAsPrincipal(session, () => approveConsent({ request, keyId }));
  const code = new URL(decision.redirect).searchParams.get("code") ?? "";
  const exchange = () =>
    token({ grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:50999/callback", code_verifier: proof, client_id: clientId });
  const results = await Promise.all([exchange(), exchange(), exchange()]);
  const statuses = results.map((result) => result.res.status).sort();
  assert.deepEqual(statuses, [200, 400, 400]);
  const winner = results.find((result) => result.res.status === 200)!.body as { access_token: string };
  assert.equal((await mcp("/api/v1/mcp", winner.access_token)).status, 401);
  assert.equal(await db.orm.public.OAuthGrant.where({ clientId }).aggregate((agg) => ({ n: agg.count() })).then((row) => row.n), 0);

  const late = await exchange();
  assert.equal(late.res.status, 400);
  assert.equal(late.body.error, "invalid_grant");
});

test("bad authorization requests never reach the consent screen", async () => {
  const { session } = await person();
  const clientId = await register();
  const challenge = pkceChallenge(verifier());
  const base = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: HUB,
    state: "s",
  };
  const unknown = await authorize({ ...base, client_id: "mcp_unknown" });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get("location"), null);
  const foreignRedirect = await authorize({ ...base, redirect_uri: "https://evil.example/callback" });
  assert.equal(foreignRedirect.status, 400);
  assert.equal(foreignRedirect.headers.get("location"), null);

  const errorOf = async (params: Record<string, string>) => {
    const res = await authorize(params);
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location") ?? "");
    assert.equal(location.origin + location.pathname, REDIRECT);
    assert.equal(location.searchParams.get("iss"), APP);
    assert.equal(location.searchParams.get("state"), "s");
    return location.searchParams.get("error");
  };
  assert.equal(await errorOf({ ...base, code_challenge_method: "plain" }), "invalid_request");
  const noChallenge: Record<string, string> = { ...base };
  delete noChallenge.code_challenge;
  assert.equal(await errorOf(noChallenge), "invalid_request");
  assert.equal(await errorOf({ ...base, resource: "https://other.example/mcp" }), "invalid_target");
  const noResource: Record<string, string> = { ...base };
  delete noResource.resource;
  assert.equal(await errorOf(noResource), "invalid_target");
  assert.equal(await errorOf({ ...base, scope: "admin" }), "invalid_scope");
  assert.equal(await errorOf({ ...base, response_type: "token" }), "unsupported_response_type");

  const request = await consentHandle(clientId, challenge);
  const denied = await runAsPrincipal(session, () => denyConsent({ request }));
  const back = new URL(denied.redirect);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("iss"), APP);
  await assert.rejects(runAsPrincipal(session, () => loadConsent({ request })), (err) => err instanceof Error && err.message === "OAUTH_REQUEST_INVALID");
});

test("tokens stop working when they expire, the user is blocked, the key is disabled, or OAuth is switched off", async () => {
  const restore = await preserveSetting(OAUTH_SETTINGS_KEY);
  try {
    const { user, session, keyId } = await person();
    const clientId = await register();
    const tokens = await issue(session, clientId, keyId);
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 200);

    await db.orm.public.User.where({ id: user.id }).update({ blocked: true });
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 401);
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })).body.error, "invalid_grant");
    await db.orm.public.User.where({ id: user.id }).update({ blocked: false });
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 200);

    await db.orm.public.VirtualKey.where({ id: keyId }).update({ blocked: true });
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 401);
    await db.orm.public.VirtualKey.where({ id: keyId }).update({ blocked: false });
    await db.orm.public.VirtualKey.where({ id: keyId }).update({ expiresAt: new Date(Date.now() - 1000) });
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 401);
    await db.orm.public.VirtualKey.where({ id: keyId }).update({ expiresAt: null });
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 200);

    const owner = sessionOf(await data.user({ isOwner: true }), { owner: true });
    await runAsPrincipal(owner, () => saveOAuthSettings({ enabled: false, registration: true }));
    const off = await mcp("/api/v1/mcp", tokens.access_token);
    assert.equal(off.status, 401);
    assert.match(off.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
    const { GET: metadata } = await import("@/app/.well-known/oauth-authorization-server/route");
    assert.equal((await metadata()).status, 404);
    await runAsPrincipal(owner, () => saveOAuthSettings({ enabled: true, registration: false }));
    const { POST: registerRoute } = await import("@/app/oauth/register/route");
    const refused = await registerRoute(
      new Request(`${APP}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      }),
    );
    assert.equal(refused.status, 403);
    const doc = (await (await metadata()).json()) as Record<string, unknown>;
    assert.equal(doc.registration_endpoint, undefined);
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 200);

    await db.orm.public.OAuthToken.where({ kind: "access" }).where((row) => row.grant.some({ userId: user.id })).updateAndCount({
      expiresAt: new Date(Date.now() - 1000),
    });
    assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 401);
    assert.ok((await purgeOAuthRecords()) >= 1);
  } finally {
    await restore();
  }
});

test("a company that turns connected apps off blocks consent and existing tokens", async () => {
  const org = await data.org();
  const user = await data.user({ orgId: org.id });
  const key = await data.key({ userId: user.id, orgId: org.id });
  const session = sessionOf(user, { permissions: ["keys:manage", "mcp:install", "mcp:read"] });
  const clientId = await register();
  const tokens = await issue(session, clientId, key.id);
  assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 200);

  const admin = await runAsPrincipal(session, () => setCompanyOAuthApps({ orgId: org.id, enabled: false }));
  assert.deepEqual(admin.companies, [{ id: org.id, alias: org.alias, enabled: false }]);
  assert.equal(admin.clients.length, 0);
  assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 401);
  const request = await consentHandle(clientId, pkceChallenge(verifier()));
  await assert.rejects(runAsPrincipal(session, () => loadConsent({ request })), (err) => err instanceof Error && err.message === "OAUTH_DISABLED");
  const otherOrg = await data.org();
  await assert.rejects(runAsPrincipal(session, () => setCompanyOAuthApps({ orgId: otherOrg.id, enabled: true })), (err) => err instanceof Error && err.message === "FORBIDDEN");
  await runAsPrincipal(session, () => setCompanyOAuthApps({ orgId: org.id, enabled: true }));
  assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 200);

  const visible = await runAsPrincipal(session, () => loadOAuthAdmin());
  assert.equal(visible.grants.length, 1);
  assert.equal(visible.grants[0]!.user?.id, user.id);
  await runAsPrincipal(session, () => revokeGrantAsAdmin({ id: visible.grants[0]!.id }));
  assert.equal((await mcp("/api/v1/mcp", tokens.access_token)).status, 401);
  assert.equal((await db.orm.public.GatewayAuditLog.where({ action: "oauth.grant_admin_revoke", actor: user.id }).all()).length, 1);
});

test("a read-only grant is stopped with insufficient_scope before a write tool runs", async () => {
  const { session, keyId } = await person();
  const server = await db.orm.public.McpServer.create({
    name: `it-oauth-scope-${randomBytes(4).toString("hex")}`,
    url: "https://tools.example/mcp",
    global: true,
    tools: [
      { name: "lookup", inputSchema: { type: "object" } },
      { name: "erase", inputSchema: { type: "object" } },
    ],
    toolActions: { lookup: "read", erase: "write" },
    refreshedAt: new Date(),
  });
  serverIds.push(server.id);
  const clientId = await register();
  const tokens = await issue(session, clientId, keyId, { readOnly: true });
  assert.equal(tokens.scope, "mcp:read");
  const listed = (await (await mcp("/api/v1/mcp", tokens.access_token)).json()) as { result: { tools: { name: string }[] } };
  const erase = listed.result.tools.find((tool) => tool.name.endsWith("erase"));
  assert.ok(erase);
  const refused = await mcp("/api/v1/mcp", tokens.access_token, { method: "tools/call", params: { name: erase.name, arguments: {} } });
  assert.equal(refused.status, 403);
  const challenge = refused.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /^Bearer error="insufficient_scope", scope="mcp:read mcp:write"/);
  assert.match(challenge, /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource\/api\/v1\/mcp"/);
});

test("own and admin revocation, client revocation, and metadata-document clients", async () => {
  const { session, keyId } = await person();
  const clientId = await register();
  await issue(session, clientId, keyId);
  const own = await runAsPrincipal(session, () => listOwnGrants());
  assert.equal(own.grants.length, 1);
  assert.equal(own.grants[0]!.client.name, "Test App");
  assert.equal((await runAsPrincipal(session, () => revokeOwnGrant({ id: own.grants[0]!.id }))).grants.length, 0);

  const second = await issue(session, clientId, keyId);
  const owner = sessionOf(await data.user({ isOwner: true }), { owner: true });
  const platform = await runAsPrincipal(owner, () => loadOAuthAdmin());
  assert.ok(platform.clients.some((client) => client.id === clientId && client.grants === 1));
  await runAsPrincipal(owner, () => revokeOAuthClient({ id: clientId }));
  assert.equal((await mcp("/api/v1/mcp", second.access_token)).status, 401);
  const blocked = await authorize({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: pkceChallenge(verifier()),
    code_challenge_method: "S256",
    resource: HUB,
  });
  assert.equal(blocked.status, 400);

  const documentId = `https://app-${randomBytes(4).toString("hex")}.example/oauth/client.json`;
  clientIds.push(documentId);
  let fetched = 0;
  const document = { client_id: documentId, client_name: "Doc App", redirect_uris: ["https://app.example/cb"] };
  const fetch: McpFetch = async () => {
    fetched += 1;
    return Response.json(document);
  };
  const resolved = await resolveClient(documentId, { fetch });
  assert.equal(resolved?.kind, "metadata");
  assert.equal(resolved?.host, new URL(documentId).hostname);
  await resolveClient(documentId, { fetch });
  assert.equal(fetched, 1);
  const lying: McpFetch = async () => Response.json({ ...document, client_id: "https://other.example/c.json" });
  await assert.rejects(resolveClient(`${documentId}x`, { fetch: lying }), (err) => err instanceof OAuthError && err.code === "invalid_client");
  const confidential: McpFetch = async () => Response.json({ ...document, client_id: `${documentId}y`, token_endpoint_auth_method: "private_key_jwt" });
  await assert.rejects(resolveClient(`${documentId}y`, { fetch: confidential }), (err) => err instanceof OAuthError && err.code === "invalid_client");
});
