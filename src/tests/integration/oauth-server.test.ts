import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { gateRequest } from "@/lib/gateway/access/gate";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { startAuthorization } from "@/lib/oauth/authorize";
import { registerClient } from "@/lib/oauth/clients";
import { approveConsent, denyConsent, loadConsent, loadConsentServers } from "@/lib/oauth/consent";
import { loadConnectedApps, revokeConnectedApp } from "@/lib/oauth/grants";
import { OAuthError } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { pruneOAuth } from "@/lib/oauth/prune";
import { revocationEndpoint, tokenEndpoint } from "@/lib/oauth/token";
import type { Permission } from "@/types/auth";
import type { OAuthTokenSet } from "@/types/oauth";
import { closeDatabase, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

afterAll(closeDatabase);

const MANAGER: Permission[] = ["keys:read", "keys:manage", "tenancy:read", "tenancy:manage", "mcp:connect"];
const REDIRECT = "http://127.0.0.1/callback";
const TOOLS = ["search", "save"].map((name) => ({ name, title: "", description: name, inputSchema: { type: "object" } }));

const oauthFailure = (code: string) => (err: unknown) => err instanceof OAuthError && err.code === code;
const failsWith = (code: string) => (err: unknown) => err instanceof Error && err.message === code;
const unauthorized = (err: unknown) => err instanceof GateError && err.status === 401;

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function serverRow(label: string) {
  return db.orm.public.McpServer.create({
    name: uniqueName(label).slice(0, 40),
    url: "http://127.0.0.1:1/mcp",
    internal: true,
    tools: TOOLS,
    toolActions: { search: "read", save: "write" },
    refreshedAt: new Date(),
  });
}

function tokenRequest(fields: Record<string, string>) {
  return tokenEndpoint(new Request("http://hub.local/oauth/token", { method: "POST" }), new URLSearchParams(fields), uniqueName("ip"));
}

function bearer(path: string, token: string) {
  return gateRequest(new Request(`http://hub.local${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` } }));
}

async function authorize(clientId: string, resource: string, challenge: string, extra: Record<string, string> = {}) {
  return startAuthorization(
    new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:43123/callback",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "state-123",
      resource,
      ...extra,
    }),
    uniqueName("ip"),
  );
}

test("an MCP client registers, gets consent, exchanges a PKCE code once, and uses an audience-bound token", async () => {
  const data = new TestData();
  const [shared, other] = await Promise.all([serverRow("oauth-a"), serverRow("oauth-b")]);
  let clientId = "";
  try {
    const org = await data.org();
    const user = await data.user({ orgId: org.id });
    const admin = sessionOf(user, { permissions: MANAGER });
    const viewer = sessionOf(await data.user({ orgId: org.id }), { permissions: ["keys:read"] });
    await db.orm.public.McpAssignment.createAndCount([
      { serverId: shared.id, orgId: org.id, access: "all" },
      { serverId: other.id, orgId: org.id, access: "read" },
    ]);
    const issuer = oauthIssuer();
    const resource = `${issuer}/api/v1/mcp/${shared.id}`;

    const registered = await registerClient(
      {
        client_name: "IT client",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      },
      uniqueName("ip"),
    );
    clientId = registered.client_id;
    assert.match(clientId, /^lho_client_/);
    assert.equal("client_secret" in registered, false);

    const { verifier, challenge } = pkce();
    assert.deepEqual(await authorize(clientId, resource, challenge, { redirect_uri: "http://127.0.0.1:1/other" }), {
      kind: "error",
      reason: "redirect_uri",
    });
    assert.deepEqual(await authorize("lho_client_unknown", resource, challenge), { kind: "error", reason: "client_unknown" });
    const noPkce = await authorize(clientId, resource, challenge, { code_challenge_method: "plain" });
    assert.equal(noPkce.kind, "redirect");
    const noPkceUrl = new URL(noPkce.kind === "redirect" ? noPkce.location : "");
    assert.equal(noPkceUrl.searchParams.get("error"), "invalid_request");
    assert.equal(noPkceUrl.searchParams.get("state"), "state-123");
    assert.equal(noPkceUrl.searchParams.get("iss"), issuer);
    const badTarget = await authorize(clientId, "https://evil.example/api/v1/mcp", challenge);
    assert.equal(badTarget.kind === "redirect" && new URL(badTarget.location).searchParams.get("error"), "invalid_target");
    const combined = await authorize(clientId, `${issuer}/api/v1/mcp`, challenge);
    assert.equal(combined.kind === "redirect" && new URL(combined.location).searchParams.get("error"), "invalid_target");
    const noResource = await authorize(clientId, resource, challenge, { resource: "" });
    assert.equal(noResource.kind === "redirect" && new URL(noResource.location).searchParams.get("error"), "invalid_target");

    const started = await authorize(clientId, resource, challenge);
    assert.equal(started.kind, "consent");
    const requestId = started.kind === "consent" ? started.requestId : "";

    const view = await runAsPrincipal(admin, () => loadConsent(requestId));
    assert.deepEqual(view.endpoint, { kind: "server", serverId: shared.id });
    assert.equal(view.client.verified, false);
    assert.equal(view.client.loopback, true);
    assert.equal(view.canIssue, true);
    assert.equal("targets" in view, false);
    const offered = await runAsPrincipal(admin, () => loadConsentServers({ requestId, target: { kind: "member", id: "stale-client" } }));
    assert.equal(offered.locked, true);
    assert.equal(offered.server?.id, shared.id);
    assert.equal(offered.readiness?.state, "ready");
    assert.deepEqual(view.access, offered);
    await assert.rejects(
      runAsPrincipal(admin, () =>
        approveConsent({ requestId, target: { kind: "self" }, servers: [{ id: other.id, access: "read" }], lifetimeDays: 30 }),
      ),
      failsWith("VALIDATION"),
    );
    await assert.rejects(
      runAsPrincipal(viewer, () =>
        approveConsent({ requestId, target: { kind: "self" }, servers: [{ id: shared.id, access: "read" }], lifetimeDays: 30 }),
      ),
    );

    const approved = await runAsPrincipal(admin, () =>
      approveConsent({ requestId, target: { kind: "self" }, servers: [{ id: shared.id, access: "read" }], lifetimeDays: 30 }),
    );
    const callback = new URL(approved.redirect);
    assert.equal(`${callback.origin}${callback.pathname}`, "http://127.0.0.1:43123/callback");
    assert.equal(callback.searchParams.get("state"), "state-123");
    assert.equal(callback.searchParams.get("iss"), issuer);
    const code = callback.searchParams.get("code") ?? "";
    assert.match(code, /^lho_ac_/);
    await assert.rejects(
      runAsPrincipal(admin, () =>
        approveConsent({ requestId, target: { kind: "self" }, servers: [{ id: shared.id, access: "read" }], lifetimeDays: 30 }),
      ),
      failsWith("OAUTH_REQUEST_EXPIRED"),
    );

    const exchange = { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: "http://127.0.0.1:43123/callback" };
    await assert.rejects(tokenRequest({ ...exchange, code_verifier: pkce().verifier }), oauthFailure("invalid_grant"));
    await assert.rejects(
      tokenRequest({ ...exchange, code_verifier: verifier, resource: `${issuer}/api/v1/mcp` }),
      oauthFailure("invalid_target"),
    );
    await assert.rejects(tokenRequest({ ...exchange, client_id: "lho_client_other", code_verifier: verifier }), oauthFailure("invalid_client"));
    const tokens: OAuthTokenSet = await tokenRequest({ ...exchange, code_verifier: verifier, resource });
    assert.match(tokens.access_token, /^lho_at_/);
    assert.match(tokens.refresh_token, /^lho_rt_/);
    assert.equal(tokens.token_type, "Bearer");
    assert.ok(tokens.expires_in > 3500 && tokens.expires_in <= 3600);

    const grant = await db.orm.public.OAuthGrant.where({ clientId }).include("key").firstOrThrow();
    assert.equal(grant.key?.kind, "oauth");
    assert.deepEqual(grant.key?.mcpServerIds, [shared.id]);
    const stored = await db.orm.public.OAuthToken.where({ grantId: grant.id }).all();
    assert.ok(stored.every((row) => row.hash !== tokens.access_token && row.hash !== tokens.refresh_token));
    assert.ok(await db.orm.public.GatewayAuditLog.where({ action: "oauth.consent", objectId: grant.id }).first());

    const principal = await bearer(`/api/v1/mcp/${shared.id}`, tokens.access_token);
    assert.equal(principal.key?.token_id, grant.keyId);
    await bearer(`/api/v1/mcp/${shared.id}/messages`, tokens.access_token);
    await assert.rejects(bearer(`/api/v1/mcp/${other.id}`, tokens.access_token), unauthorized);
    await assert.rejects(bearer("/api/v1/mcp", tokens.access_token), unauthorized);
    await assert.rejects(bearer("/api/v1/chat/completions", tokens.access_token), unauthorized);
    await assert.rejects(bearer(`/api/v1/mcp/${shared.id}`, tokens.refresh_token), unauthorized);
    await assert.rejects(authenticateBearer(tokens.access_token, "subscription", `/api/v1/mcp/${shared.id}`), unauthorized);

    const apps = await runAsPrincipal(admin, () => loadConnectedApps());
    assert.deepEqual(
      apps.grants.map((row) => [row.id, row.own, row.servers.map((server) => server.access)]),
      [[grant.id, true, ["read"]]],
    );
    assert.deepEqual((await runAsPrincipal(viewer, () => loadConnectedApps())).grants, []);
    await assert.rejects(
      runAsPrincipal(viewer, () => revokeConnectedApp(grant.id)),
      failsWith("OAUTH_GRANT_NOT_FOUND"),
    );

    await assert.rejects(tokenRequest({ ...exchange, code_verifier: verifier }), oauthFailure("invalid_grant"));
    assert.equal(await db.orm.public.OAuthGrant.where({ id: grant.id }).first(), null);
    assert.equal(await db.orm.public.VirtualKey.where({ id: grant.keyId }).first(), null);
    await assert.rejects(bearer(`/api/v1/mcp/${shared.id}`, tokens.access_token), unauthorized);
  } finally {
    await db.orm.public.OAuthClient.where({ id: clientId }).deleteAndCount();
    await db.orm.public.McpServer.where((server) => server.id.in([shared.id, other.id])).deleteAndCount();
    await data.cleanup();
  }
});

test("refresh tokens rotate, a replay after the grace window revokes the grant, and clients can revoke", async () => {
  const data = new TestData();
  const server = await serverRow("oauth-refresh");
  let clientId = "";
  try {
    const org = await data.org();
    const admin = sessionOf(await data.user({ orgId: org.id }), { permissions: MANAGER });
    await db.orm.public.McpAssignment.create({ serverId: server.id, orgId: org.id, access: "all" });
    const path = `/api/v1/mcp/${server.id}`;
    const resource = `${oauthIssuer()}${path}`;
    clientId = (await registerClient({ client_name: "Refresh client", redirect_uris: [REDIRECT] }, uniqueName("ip"))).client_id;

    async function connect(): Promise<OAuthTokenSet> {
      const { verifier, challenge } = pkce();
      const started = await authorize(clientId, resource, challenge);
      assert.equal(started.kind, "consent");
      const requestId = started.kind === "consent" ? started.requestId : "";
      const servers = await runAsPrincipal(admin, () => loadConsentServers({ requestId, target: { kind: "self" } }));
      assert.equal(servers.locked, true);
      const offered = servers.server;
      assert.equal(offered?.id, server.id);
      assert.ok(offered);
      const access = offered.usefulFrom;
      const { redirect } = await runAsPrincipal(admin, () =>
        approveConsent({ requestId, target: { kind: "self" }, servers: [{ id: server.id, access }], lifetimeDays: 1 }),
      );
      const code = new URL(redirect).searchParams.get("code") ?? "";
      return tokenRequest({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: "http://127.0.0.1:43123/callback",
      });
    }

    const first = await connect();
    await bearer(path, first.access_token);
    await bearer(`${path}/sse`, first.access_token);
    await assert.rejects(bearer("/api/v1/mcp", first.access_token), unauthorized);

    const rotated = await tokenRequest({ grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token });
    assert.notEqual(rotated.refresh_token, first.refresh_token);
    await bearer(path, rotated.access_token);
    await assert.rejects(
      tokenRequest({ grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token }),
      oauthFailure("invalid_grant"),
    );
    const grant = await db.orm.public.OAuthGrant.where({ clientId }).firstOrThrow();
    assert.ok(grant.expiresAt.getTime() - Date.now() <= 24 * 60 * 60 * 1000);
    await db.orm.public.OAuthToken.where({ grantId: grant.id })
      .where((token) => token.usedAt.isNotNull())
      .updateAndCount({ usedAt: new Date(Date.now() - 60_000) });
    await assert.rejects(
      tokenRequest({ grant_type: "refresh_token", client_id: clientId, refresh_token: first.refresh_token }),
      oauthFailure("invalid_grant"),
    );
    assert.equal(await db.orm.public.OAuthGrant.where({ id: grant.id }).first(), null);
    await assert.rejects(bearer(path, rotated.access_token), unauthorized);

    const second = await connect();
    await revocationEndpoint(
      new Request("http://hub.local/oauth/revoke", { method: "POST" }),
      new URLSearchParams({ client_id: "lho_client_other", token: second.refresh_token }),
      uniqueName("ip"),
    ).catch(() => undefined);
    await bearer(path, second.access_token);
    await revocationEndpoint(
      new Request("http://hub.local/oauth/revoke", { method: "POST" }),
      new URLSearchParams({ client_id: clientId, token: second.refresh_token }),
      uniqueName("ip"),
    );
    await assert.rejects(bearer(path, second.access_token), unauthorized);

    const third = await connect();
    const thirdGrant = await db.orm.public.OAuthGrant.where({ clientId }).firstOrThrow();
    const after = await runAsPrincipal(admin, () => revokeConnectedApp(thirdGrant.id));
    assert.deepEqual(after.grants, []);
    await assert.rejects(bearer(path, third.access_token), unauthorized);
    assert.ok(await db.orm.public.GatewayAuditLog.where({ action: "oauth.revoke", objectId: thirdGrant.id }).first());

    const { challenge } = pkce();
    const denied = await authorize(clientId, resource, challenge);
    const deniedId = denied.kind === "consent" ? denied.requestId : "";
    const { redirect } = await runAsPrincipal(admin, () => denyConsent(deniedId));
    assert.equal(new URL(redirect).searchParams.get("error"), "access_denied");
    await assert.rejects(
      runAsPrincipal(admin, () => loadConsent(deniedId)),
      failsWith("OAUTH_REQUEST_EXPIRED"),
    );

    await db.orm.public.OAuthClient.where({ id: clientId }).updateAndCount({ lastUsedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) });
    await pruneOAuth();
    assert.equal(await db.orm.public.OAuthClient.where({ id: clientId }).first(), null);
  } finally {
    await db.orm.public.OAuthClient.where({ id: clientId }).deleteAndCount();
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});

test("a knowledge base resource gets consent for exactly that knowledge base and a token bound to its address", async () => {
  const data = new TestData();
  const server = await serverRow("oauth-kb");
  let clientId = "";
  try {
    const org = await data.org();
    const foreignOrg = await data.org();
    const user = await data.user({ orgId: org.id });
    const admin = sessionOf(user, { permissions: MANAGER });
    await db.orm.public.McpAssignment.create({ serverId: server.id, orgId: org.id, access: "all" });
    const store = (orgId: string, name: string) =>
      db.orm.public.VectorStore.create({
        id: `vs_${uniqueName("kb").replace(/-/g, "")}`,
        orgId,
        name,
        embeddingModel: "text-embedding-3-small",
      });
    const [handbook, wiki, foreign] = await Promise.all([store(org.id, "Handbook"), store(org.id, "Wiki"), store(foreignOrg.id, "Foreign")]);
    const issuer = oauthIssuer();
    const resource = `${issuer}/api/v1/mcpkb/${handbook.id}`;
    const registered = await registerClient(
      {
        client_name: "KB client",
        redirect_uris: [REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      },
      uniqueName("ip"),
    );
    clientId = registered.client_id;

    const { verifier, challenge } = pkce();
    const foreignStart = await authorize(clientId, `${issuer}/api/v1/mcpkb/${foreign.id}`, challenge);
    assert.equal(foreignStart.kind, "consent");
    const foreignId = foreignStart.kind === "consent" ? foreignStart.requestId : "";
    const foreignOffer = await runAsPrincipal(admin, () => loadConsentServers({ requestId: foreignId, target: { kind: "self" } }));
    assert.deepEqual(foreignOffer, { server: null, readiness: null, knowledgeBases: [], locked: true });
    await assert.rejects(
      runAsPrincipal(admin, () =>
        approveConsent({ requestId: foreignId, target: { kind: "self" }, servers: [], knowledgeBases: [foreign.id], lifetimeDays: 1 }),
      ),
      failsWith("VALIDATION"),
    );

    const started = await authorize(clientId, resource, challenge);
    const requestId = started.kind === "consent" ? started.requestId : "";
    const view = await runAsPrincipal(admin, () => loadConsent(requestId));
    assert.deepEqual(view.endpoint, { kind: "kb", storeId: handbook.id });
    assert.deepEqual(view.systemChoices, []);
    const offered = await runAsPrincipal(admin, () => loadConsentServers({ requestId, target: { kind: "self" } }));
    assert.equal(offered.locked, true);
    assert.equal(offered.server, null);
    assert.deepEqual(
      offered.knowledgeBases.map((base) => base.id),
      [handbook.id],
    );
    const approve = (input: Record<string, unknown>) =>
      runAsPrincipal(admin, () => approveConsent({ requestId, target: { kind: "self" }, servers: [], lifetimeDays: 1, ...input }));
    await assert.rejects(approve({ knowledgeBases: [] }), failsWith("OAUTH_KNOWLEDGE_REQUIRED"));
    await assert.rejects(approve({ knowledgeBases: [wiki.id] }), failsWith("VALIDATION"));
    await assert.rejects(approve({ knowledgeBases: [handbook.id], servers: [{ id: server.id, access: "read" }] }), failsWith("VALIDATION"));
    const approved = await approve({ knowledgeBases: [handbook.id] });
    const code = new URL(approved.redirect).searchParams.get("code") ?? "";
    const tokens: OAuthTokenSet = await tokenRequest({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: "http://127.0.0.1:43123/callback",
      code_verifier: verifier,
      resource,
    });

    const grant = await db.orm.public.OAuthGrant.where({ clientId }).include("key").firstOrThrow();
    assert.deepEqual(grant.key?.knowledgeStoreIds, [handbook.id]);
    assert.deepEqual(grant.key?.mcpServerIds, []);
    const principal = await bearer(`/api/v1/mcpkb/${handbook.id}`, tokens.access_token);
    assert.equal(principal.key?.token_id, grant.keyId);
    await bearer(`/api/v1/mcpkb/${handbook.id}/sse`, tokens.access_token);
    await assert.rejects(bearer("/api/v1/mcpkb", tokens.access_token), unauthorized);
    await assert.rejects(bearer(`/api/v1/mcpkb/${wiki.id}`, tokens.access_token), unauthorized);
    await assert.rejects(bearer(`/api/v1/mcp/${server.id}`, tokens.access_token), unauthorized);

    const apps = await runAsPrincipal(admin, () => loadConnectedApps());
    assert.deepEqual(
      apps.grants.map((row) => row.knowledgeBases),
      [[{ id: handbook.id, name: "Handbook" }]],
    );
  } finally {
    await db.orm.public.OAuthClient.where({ id: clientId }).deleteAndCount();
    await db.orm.public.McpServer.where({ id: server.id }).deleteAndCount();
    await data.cleanup();
  }
});
