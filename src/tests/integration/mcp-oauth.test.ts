import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { McpError } from "@/lib/mcp/errors";
import { MCP_OAUTH_PENDING_COOKIE } from "@/lib/mcp/oauth";
import { saveMcpInstallation } from "@/lib/mcp/catalog";
import {
  completeMcpOAuth,
  disconnectInstallationOAuth,
  disconnectMcpOAuth,
  startInstallationOAuth,
  startMcpOAuth,
} from "@/lib/mcp/server-oauth";
import { probeMcpServer, refreshToolsFromInstance } from "@/lib/mcp/server-probe";
import { createMcpServer, deleteMcpServer, loadMcpServerList, updateMcpServer } from "@/lib/mcp/servers";
import { createExecutor, loadMcpServers, serverRecord } from "@/lib/mcp/toolset";
import type { JsonMap } from "@/types/gateway";
import type { McpBoundTool } from "@/types/mcp";
import { closeDatabase, createUser, ownerSession, uniqueName } from "./support/database";
import { sessionOf } from "./support/fixtures";

type Code = { clientId: string; challenge: string; redirectUri: string; resource: string; scope: string };

const state = {
  port: 0,
  clients: new Map<string, { secret: string; redirectUris: string[] }>(),
  codes: new Map<string, Code>(),
  access: new Set<string>(),
  refresh: new Map<string, string>(),
  issued: 0,
  refuseRefresh: false,
  mcpAuth: [] as string[],
  revoked: [] as string[],
  scopeNeeded: "",
};

const base = () => `http://127.0.0.1:${state.port}`;
const issuer = () => `${base()}/auth`;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function issue(clientId: string, refresh = true) {
  state.issued += 1;
  const access = `at-${state.issued}`;
  state.access.add(access);
  const body: JsonMap = { access_token: access, token_type: "Bearer", expires_in: 3600, scope: "tools:read" };
  if (refresh) {
    body.refresh_token = `rt-${state.issued}`;
    state.refresh.set(`rt-${state.issued}`, clientId);
  }
  return body;
}

function basicClient(req: IncomingMessage): { id: string; secret: string } | null {
  const header = String(req.headers.authorization ?? "");
  if (!header.startsWith("Basic ")) return null;
  const [id, secret] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
  return { id: decodeURIComponent(id ?? ""), secret: decodeURIComponent(secret ?? "") };
}

function token(req: IncomingMessage, res: ServerResponse, form: URLSearchParams) {
  const client = basicClient(req);
  const known = client ? state.clients.get(client.id) : undefined;
  if (!client || !known || known.secret !== client.secret) return json(res, 401, { error: "invalid_client" });
  const grant = form.get("grant_type");
  if (grant === "client_credentials") {
    if (form.get("resource") !== `${base()}/mcp`) return json(res, 400, { error: "invalid_target" });
    return json(res, 200, issue(client.id, false));
  }
  if (grant === "refresh_token") {
    const refreshToken = form.get("refresh_token") ?? "";
    if (state.refuseRefresh || state.refresh.get(refreshToken) !== client.id) return json(res, 400, { error: "invalid_grant" });
    state.refresh.delete(refreshToken);
    return json(res, 200, issue(client.id));
  }
  const code = state.codes.get(form.get("code") ?? "");
  state.codes.delete(form.get("code") ?? "");
  const verifier = form.get("code_verifier") ?? "";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  if (
    !code ||
    code.clientId !== client.id ||
    code.challenge !== challenge ||
    code.redirectUri !== form.get("redirect_uri") ||
    code.resource !== form.get("resource")
  ) {
    return json(res, 400, { error: "invalid_grant" });
  }
  return json(res, 200, issue(client.id));
}

function mcp(req: IncomingMessage, res: ServerResponse, body: JsonMap) {
  const auth = String(req.headers.authorization ?? "");
  state.mcpAuth.push(auth);
  if (!state.access.has(auth.replace(/^Bearer /, ""))) {
    res.writeHead(401, {
      "WWW-Authenticate": `Bearer resource_metadata="${base()}/.well-known/oauth-protected-resource/mcp", scope="tools:read"`,
    });
    res.end();
    return;
  }
  if (state.scopeNeeded && body.method === "tools/call") {
    res.writeHead(403, { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${state.scopeNeeded}"` });
    res.end();
    return;
  }
  const result: JsonMap =
    body.method === "server/discover"
      ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "Vault" } } }
      : body.method === "tools/list"
        ? { tools: [{ name: "lookup", inputSchema: { type: "object", properties: { key: { type: "string" } } } }] }
        : { content: [{ type: "text", text: `value of ${String(((body.params as JsonMap).arguments as JsonMap).key)}` }] };
  json(res, 200, { jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
}

const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  const path = new URL(req.url ?? "/", base()).pathname;
  if (req.method === "POST" && path === "/mcp") return mcp(req, res, JSON.parse(raw) as JsonMap);
  if (path === "/.well-known/oauth-protected-resource/mcp") {
    return json(res, 200, { resource: `${base()}/mcp`, authorization_servers: [issuer()], scopes_supported: ["tools:read"] });
  }
  if (path === "/.well-known/oauth-authorization-server/auth") {
    return json(res, 200, {
      issuer: issuer(),
      authorization_endpoint: `${issuer()}/authorize`,
      token_endpoint: `${issuer()}/token`,
      registration_endpoint: `${issuer()}/register`,
      revocation_endpoint: `${issuer()}/revoke`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic"],
      scopes_supported: ["tools:read", "offline_access"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (req.method === "POST" && path === "/auth/register") {
    const meta = JSON.parse(raw) as JsonMap;
    const id = `dyn-${state.clients.size + 1}`;
    state.clients.set(id, { secret: `${id}-secret`, redirectUris: meta.redirect_uris as string[] });
    return json(res, 201, { client_id: id, client_secret: `${id}-secret`, token_endpoint_auth_method: "client_secret_basic" });
  }
  if (req.method === "POST" && path === "/auth/token") return token(req, res, new URLSearchParams(raw));
  if (req.method === "POST" && path === "/auth/revoke") {
    const client = basicClient(req);
    if (!client || state.clients.get(client.id)?.secret !== client.secret) return json(res, 401, { error: "invalid_client" });
    state.revoked.push(new URLSearchParams(raw).get("token") ?? "");
    return json(res, 200, {});
  }
  json(res, 404, { error: "not_found" });
});

function approve(authorizeUrl: string, scope = "tools:read offline_access") {
  const url = new URL(authorizeUrl);
  const params = url.searchParams;
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  assert.equal(url.origin + url.pathname, `${issuer()}/authorize`);
  assert.ok(state.clients.get(clientId)?.redirectUris.includes(redirectUri));
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(params.get("resource"), `${base()}/mcp`);
  assert.equal(params.get("scope"), scope);
  const code = `code-${state.codes.size + state.issued + 1}`;
  state.codes.set(code, {
    clientId,
    challenge: params.get("code_challenge") ?? "",
    redirectUri,
    resource: params.get("resource") ?? "",
    scope: params.get("scope") ?? "",
  });
  return { code, state: params.get("state") ?? "", iss: issuer(), error: "" };
}

const bound = (serverId: string): McpBoundTool => ({
  name: "mcp__vault__lookup",
  serverId,
  serverName: "vault",
  tool: { name: "lookup", title: "", description: "", inputSchema: { type: "object" } },
});

async function callTool(serverId: string) {
  const row = await db.orm.public.McpServer.where({ id: serverId }).firstOrThrow();
  const executor = createExecutor(new Map([[serverId, serverRecord(row)]]));
  try {
    return await executor.call(bound(serverId), { key: "alpha" }, AbortSignal.timeout(10_000));
  } finally {
    await executor.close();
  }
}

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.port = (server.address() as AddressInfo).port;
  state.clients.set("m2m", { secret: "m2m-secret", redirectUris: [] });
});

afterAll(async () => {
  server.close();
  await closeDatabase();
});

const input = (overrides: Partial<Record<string, unknown>> = {}) => ({
  name: uniqueName("vault").slice(0, 40),
  description: "",
  url: `${base()}/mcp`,
  authType: "oauth",
  authHeader: "",
  secret: "",
  clearSecret: false,
  oauthGrant: "authorization_code",
  oauthClientId: "",
  oauthScopes: "",
  internal: true,
  enabled: true,
  global: false,
  toolsRestricted: false,
  allowedTools: [],
  ...overrides,
});

test("an operator signs in to an OAuth MCP server and the gateway keeps the token fresh", async () => {
  const owner = await ownerSession();
  const ids: string[] = [];
  try {
    const created = await runAsPrincipal(owner, () => createMcpServer(input()));
    const id = created.server.id;
    ids.push(id);
    assert.equal(created.server.status, "signin");
    assert.equal(created.server.lastError, "MCP_AUTH_REQUIRED");

    const probe = await runAsPrincipal(owner, () =>
      probeMcpServer({ id, url: `${base()}/mcp`, authType: "oauth", authHeader: "", secret: "", internal: true }),
    );
    assert.equal(probe.error, "MCP_AUTH_REQUIRED");

    const started = await runAsPrincipal(owner, () => startMcpOAuth(id));
    const pendingCookie = (await cookies()).get(MCP_OAUTH_PENDING_COOKIE)?.value ?? "";
    assert.ok(pendingCookie.startsWith("enc1:"));
    const answer = approve(started.url);

    const done = await runAsPrincipal(owner, () => completeMcpOAuth(answer));
    assert.equal((await cookies()).get(MCP_OAUTH_PENDING_COOKIE), undefined);
    assert.equal(done.server.status, "connected");
    assert.deepEqual(
      done.server.tools.map((tool) => tool.name),
      ["lookup"],
    );
    assert.equal(done.server.era, "modern");
    assert.equal(done.server.oauth?.status, "active");
    assert.equal(done.server.oauth?.scope, "tools:read");
    assert.equal(done.instanceId, null);

    const login = await db.orm.public.McpOAuthLogin.where({ serverId: id }).firstOrThrow();
    assert.ok(login.tokens.startsWith("enc1:") && login.client.startsWith("enc1:"));
    assert.ok(!login.tokens.includes("at-") && !login.client.includes("secret"));
    assert.equal(login.issuer, issuer());
    assert.equal((await db.orm.public.GatewayAuditLog.where({ objectId: id, action: "mcp_server.oauth_connect" }).all()).length, 1);

    assert.deepEqual(await callTool(id), { text: "value of alpha", isError: false });
    const firstToken = state.mcpAuth.at(-1);

    await db.orm.public.McpOAuthLogin.where({ serverId: id }).update({ expiresAt: new Date(Date.now() - 1_000) });
    assert.deepEqual(await callTool(id), { text: "value of alpha", isError: false });
    const renewed = await db.orm.public.McpOAuthLogin.where({ serverId: id }).firstOrThrow();
    assert.equal(renewed.version, login.version + 1);
    assert.notEqual(state.mcpAuth.at(-1), firstToken);

    state.access.delete(String(state.mcpAuth.at(-1)).replace(/^Bearer /, ""));
    assert.deepEqual(await callTool(id), { text: "value of alpha", isError: false });
    assert.equal((await db.orm.public.McpOAuthLogin.where({ serverId: id }).firstOrThrow()).version, login.version + 2);

    state.refuseRefresh = true;
    await db.orm.public.McpOAuthLogin.where({ serverId: id }).update({ expiresAt: new Date(Date.now() - 1_000) });
    await assert.rejects(callTool(id), (err) => err instanceof McpError && err.code === "MCP_AUTH_REQUIRED");
    state.refuseRefresh = false;
    assert.equal((await db.orm.public.McpOAuthLogin.where({ serverId: id }).firstOrThrow()).status, "expired");
    const listed = await runAsPrincipal(owner, () => loadMcpServerList());
    assert.equal(listed.servers.find((row) => row.id === id)?.status, "signin");
    assert.equal(listed.redirectUri, "http://localhost:3000/internal-api/mcp/oauth/callback");

    const again = await runAsPrincipal(owner, () => startMcpOAuth(id));
    const reused = new URL(again.url).searchParams.get("client_id");
    assert.equal(reused, new URL(started.url).searchParams.get("client_id"));
    const forged = { ...approve(again.url), iss: "http://evil.test" };
    await assert.rejects(
      runAsPrincipal(owner, () => completeMcpOAuth(forged)),
      (err) => err instanceof McpError && err.code === "MCP_OAUTH_STATE",
    );
    await assert.rejects(
      runAsPrincipal(owner, () => completeMcpOAuth(approve(again.url))),
      (err) => err instanceof McpError && err.code === "MCP_OAUTH_STATE",
    );

    const chain = { orgId: "", teamId: "", projectId: "", memberId: "", keyId: "" };
    await db.orm.public.McpServer.where({ id }).update({ global: true });
    assert.equal(
      (await loadMcpServers(chain)).servers.some((row) => row.serverId === id),
      false,
    );
    await db.orm.public.McpOAuthLogin.where({ serverId: id }).update({ status: "active" });
    assert.equal(
      (await loadMcpServers(chain)).servers.some((row) => row.serverId === id),
      true,
    );

    const revokedBefore = state.revoked.length;
    const signedOut = await runAsPrincipal(owner, () => disconnectMcpOAuth(id));
    assert.equal(state.revoked.length, revokedBefore + 1);
    assert.match(state.revoked.at(-1) ?? "", /^rt-/);
    assert.equal(signedOut.server.status, "signin");
    assert.equal(signedOut.server.oauth, null);
    assert.equal((await db.orm.public.McpOAuthLogin.where({ serverId: id }).all()).length, 0);
    assert.equal(
      (await loadMcpServers(chain)).servers.some((row) => row.serverId === id),
      false,
    );
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(ids)).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where({ objectType: "mcp_server", actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("client credentials connect without a person and reset when the server changes", async () => {
  const owner = await ownerSession();
  const ids: string[] = [];
  try {
    const trial = await runAsPrincipal(owner, () =>
      probeMcpServer({
        url: `${base()}/mcp`,
        authType: "oauth",
        authHeader: "",
        secret: "m2m-secret",
        internal: true,
        oauthGrant: "client_credentials",
        oauthClientId: "m2m",
      }),
    );
    assert.equal(trial.connected, true);
    const leftover = await db.orm.public.McpOAuthLogin.where({ issuer: issuer() })
      .where((login) => login.server.some({ url: `${base()}/mcp` }))
      .all();
    assert.equal(leftover.length, 0);

    await assert.rejects(
      runAsPrincipal(owner, () => createMcpServer(input({ oauthGrant: "client_credentials", oauthClientId: "m2m" }))),
      /MCP_SECRET_REQUIRED/,
    );
    const created = await runAsPrincipal(owner, () =>
      createMcpServer(input({ oauthGrant: "client_credentials", oauthClientId: "m2m", secret: "m2m-secret" })),
    );
    const id = created.server.id;
    ids.push(id);
    assert.equal(created.server.status, "connected");
    assert.equal(created.server.oauth?.status, "active");
    const login = await db.orm.public.McpOAuthLogin.where({ serverId: id }).firstOrThrow();
    assert.equal(login.issuer, issuer());

    await db.orm.public.McpOAuthLogin.where({ serverId: id }).update({ expiresAt: new Date(Date.now() - 1_000) });
    assert.deepEqual(await callTool(id), { text: "value of alpha", isError: false });
    assert.ok((await db.orm.public.McpOAuthLogin.where({ serverId: id }).firstOrThrow()).version > login.version);

    const updated = await runAsPrincipal(owner, () =>
      updateMcpServer({ id, ...input({ name: created.server.name, oauthGrant: "client_credentials", oauthClientId: "other" }) }),
    );
    assert.equal(updated.server.lastError, "MCP_OAUTH_TOKEN");
    assert.equal((await db.orm.public.McpOAuthLogin.where({ serverId: id }).all()).length, 0);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(ids)).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where({ objectType: "mcp_server", actor: owner.user.id }).deleteAndCount();
    await db.orm.public.User.where({ id: owner.user.id }).delete();
  }
});

test("a company signs in to a template server with its own account, steps up on insufficient_scope, and revokes on sign-out", async () => {
  const owner = await ownerSession();
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const other = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  const admin = sessionOf(await createUser({ orgId: org.id }), { permissions: ["mcp:read", "mcp:install"] });
  const outsider = sessionOf(await createUser({ orgId: other.id }), { permissions: ["mcp:read", "mcp:install"] });
  const ids: string[] = [];
  try {
    const created = await runAsPrincipal(owner, () => createMcpServer(input()));
    const id = created.server.id;
    ids.push(id);
    await db.orm.public.McpServer.where({ id }).update({ template: true, credentialMode: "company", global: true });

    await runAsPrincipal(admin, () =>
      saveMcpInstallation({ serverId: id, orgId: org.id, enabled: true, baseUrl: "", authType: "oauth", authHeader: "", secret: "" }),
    );
    await assert.rejects(
      runAsPrincipal(outsider, () => startInstallationOAuth({ serverId: id, orgId: org.id })),
      /FORBIDDEN/,
    );
    const chain = { orgId: org.id, teamId: "", projectId: "", memberId: "", keyId: "" };
    assert.equal(
      (await loadMcpServers(chain)).servers.some((row) => row.serverId === id),
      false,
    );

    const before = await db.orm.public.McpServer.where({ id }).select("tools", "transport", "protocolVersion", "refreshedAt").firstOrThrow();
    const started = await runAsPrincipal(admin, () => startInstallationOAuth({ serverId: id, orgId: org.id }));
    const done = await runAsPrincipal(admin, () => completeMcpOAuth(approve(started.url)));
    const installation = done.server.installations.find((row) => row.orgId === org.id);
    assert.deepEqual(
      await db.orm.public.McpServer.where({ id }).select("tools", "transport", "protocolVersion", "refreshedAt").firstOrThrow(),
      before,
    );
    assert.equal(
      (await loadMcpServers(chain)).servers.some((row) => row.serverId === id),
      false,
    );
    await assert.rejects(
      runAsPrincipal(admin, () => refreshToolsFromInstance({ serverId: id, instanceId: installation!.id })),
      /FORBIDDEN/,
    );
    const refreshed = await runAsPrincipal(owner, () => refreshToolsFromInstance({ serverId: id, instanceId: installation!.id }));
    assert.equal(refreshed.test.connected, true);
    assert.equal(refreshed.test.instanceId, installation!.id);
    assert.ok(refreshed.server.tools.length > 0);
    assert.equal((await db.orm.public.McpServer.where({ id }).select("transport").firstOrThrow()).transport, before.transport);
    assert.equal(installation?.authType, "oauth");
    assert.equal(installation?.oauth?.status, "active");
    assert.equal(done.instanceId, installation?.id);
    const checked = await db.orm.public.McpInstallation.where({ id: installation!.id }).select("checkedAt").firstOrThrow();
    assert.ok(checked.checkedAt);
    assert.equal((await db.orm.public.McpOAuthLogin.where({ serverId: id }).all()).length, 0);
    const login = await db.orm.public.McpInstallationLogin.where({ installationId: installation!.id }).firstOrThrow();
    assert.ok(login.tokens.startsWith("enc1:"));
    assert.equal(login.connectedById, admin.user.id);
    assert.equal(login.revocationEndpoint, `${issuer()}/revoke`);
    assert.equal((await db.orm.public.GatewayAuditLog.where({ objectId: id, action: "mcp_installation.oauth_connect" }).all()).length, 1);

    const loaded = await loadMcpServers(chain);
    assert.equal(
      loaded.servers.some((row) => row.serverId === id),
      true,
    );
    assert.equal(loaded.records.get(id)?.installationId, installation!.id);
    const otherChain = { ...chain, orgId: other.id };
    assert.equal(
      (await loadMcpServers(otherChain)).servers.some((row) => row.serverId === id),
      false,
    );
    const executor = createExecutor(loaded.records);
    try {
      assert.deepEqual(await executor.call(bound(id), { key: "alpha" }, AbortSignal.timeout(10_000)), {
        text: "value of alpha",
        isError: false,
      });
    } finally {
      await executor.close();
    }

    state.scopeNeeded = "tools:read tools:write";
    const stepUp = createExecutor(loaded.records);
    try {
      await assert.rejects(
        stepUp.call(bound(id), { key: "alpha" }, AbortSignal.timeout(10_000)),
        (err) => err instanceof McpError && err.code === "MCP_AUTH_SCOPE",
      );
    } finally {
      await stepUp.close();
      state.scopeNeeded = "";
    }
    const needing = await db.orm.public.McpInstallationLogin.where({ installationId: installation!.id }).firstOrThrow();
    assert.equal(needing.needsScope, "tools:read tools:write");
    const listed = await runAsPrincipal(admin, () => loadMcpServerList());
    assert.equal(listed.servers.find((row) => row.id === id)?.installations[0]?.oauth?.needsScope, "tools:read tools:write");

    const again = await runAsPrincipal(admin, () => startInstallationOAuth({ serverId: id, orgId: org.id }));
    await runAsPrincipal(admin, () => completeMcpOAuth(approve(again.url, "tools:read tools:write offline_access")));
    assert.equal((await db.orm.public.McpInstallationLogin.where({ installationId: installation!.id }).firstOrThrow()).needsScope, "");

    const revokedBefore = state.revoked.length;
    const signedOut = await runAsPrincipal(admin, () => disconnectInstallationOAuth({ serverId: id, orgId: org.id }));
    assert.equal(state.revoked.length, revokedBefore + 1);
    assert.equal(signedOut.server.installations[0]?.oauth, null);
    assert.equal((await db.orm.public.McpInstallationLogin.where({ installationId: installation!.id }).all()).length, 0);
    assert.equal(
      (await loadMcpServers(chain)).servers.some((row) => row.serverId === id),
      false,
    );

    const third = await runAsPrincipal(admin, () => startInstallationOAuth({ serverId: id, orgId: org.id }));
    await runAsPrincipal(admin, () => completeMcpOAuth(approve(third.url)));
    const beforeDelete = state.revoked.length;
    await runAsPrincipal(owner, () => deleteMcpServer(id));
    ids.length = 0;
    assert.equal(state.revoked.length, beforeDelete + 1);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in(ids)).deleteAndCount();
    await db.orm.public.GatewayAuditLog.where((row) => row.actor.in([owner.user.id, admin.user.id, outsider.user.id])).deleteAndCount();
    await db.orm.public.User.where((row) => row.id.in([owner.user.id, admin.user.id, outsider.user.id])).deleteAndCount();
    await db.orm.public.Organization.where((row) => row.id.in([org.id, other.id])).deleteAndCount();
  }
});
