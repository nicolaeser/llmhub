import "server-only";
import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { companyOf } from "@/lib/auth/scope";
import { loginData } from "@/lib/mcp/auth";
import { McpError, mcpErrorCode } from "@/lib/mcp/errors";
import {
  MCP_OAUTH_PENDING_COOKIE,
  assertEndpoint,
  authorizationUrl,
  discoverOAuth,
  issuerAccepted,
  manualClient,
  mcpOAuthRedirectUri,
  mergeScopes,
  newPending,
  openClient,
  openPending,
  pendingCookieOptions,
  redirectAllowed,
  registerClient,
  sealPending,
  tokenRequest,
} from "@/lib/mcp/oauth";
import { storeLogin, type LoginTarget } from "@/lib/mcp/oauth-login-store";
import { revokeAndForget } from "@/lib/mcp/oauth-revoke";
import { managesMcp, mcpAccess, requireMcpManager } from "@/lib/mcp/scope";
import { assertUrl, parse } from "@/lib/mcp/server-input";
import { probe, storeProbe } from "@/lib/mcp/server-probe";
import { loadRow, scopedView, type ServerRow } from "@/lib/mcp/server-view";
import { installationOAuthAllowed, serverRecord } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import { env } from "@/lib/env";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { mcpInstallationTargetSchema, mcpOAuthCallbackSchema, mcpServerIdSchema } from "@/schemas/mcp";
import type { AuthenticatedSession } from "@/types/auth";

type PreviousLogin = { issuer: string; client: string; scope: string; needsScope: string } | null;

async function mcpStep<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof McpError) throw err;
    const code = mcpErrorCode(err);
    logger.warn("mcp.oauth_failed", { code, ...errorFields(err) });
    throw new McpError(code);
  }
}

async function beginLogin(session: AuthenticatedSession, row: ServerRow, target: LoginTarget, previous: PreviousLogin) {
  const record = serverRecord(row);
  if (record.authType !== "oauth" || record.oauthGrant !== "authorization_code") throw new Error("VALIDATION");
  if (!redirectAllowed()) throw new McpError("MCP_OAUTH_APP_URL");
  assertUrl(record.url, record.internal);
  const fetch = guardedFetch(record.internal);
  const previousScope = mergeScopes(previous?.scope ?? "", previous?.needsScope ?? "");
  const discovery = await mcpStep(() =>
    discoverOAuth({ url: record.url, scopes: record.oauthScopes, previousScope, offline: true }, fetch),
  );
  const { server } = discovery;
  if (!server.authorizationEndpoint) throw new McpError("MCP_OAUTH_UNSUPPORTED", "authorization endpoint");
  if (!server.codeChallengeMethods.includes("S256")) throw new McpError("MCP_OAUTH_UNSUPPORTED", "PKCE S256");
  assertEndpoint(server.authorizationEndpoint, record.internal);
  const redirectUri = mcpOAuthRedirectUri();
  const stored = previous && previous.issuer === server.issuer ? openClient(previous.client) : null;
  const reusable = stored && stored.registration !== "manual" && stored.redirectUri === redirectUri ? stored : null;
  const client = record.oauthClientId
    ? manualClient({ clientId: record.oauthClientId, sealedSecret: record.authSecret, redirectUri }, server)
    : (reusable ?? (await mcpStep(() => registerClient({ server, scope: discovery.scope, redirectUri }, fetch))));
  const pending = newPending({
    serverId: row.id,
    installationId: target.installationId ?? "",
    userId: session.user.id,
    url: record.url,
    issuer: server.issuer,
    issParameter: server.issParameter,
    tokenEndpoint: server.tokenEndpoint,
    revocationEndpoint: server.revocationEndpoint,
    resource: discovery.resource,
    scope: discovery.scope,
    client,
  });
  (await cookies()).set({ ...pendingCookieOptions(), value: sealPending(pending) });
  return { url: authorizationUrl(server, client, pending) };
}

export async function startMcpOAuth(rawId: unknown) {
  const session = await requireMcpManager();
  const row = await loadRow(parse(mcpServerIdSchema, rawId));
  return beginLogin(session, row, { serverId: row.id }, row.oauthLogin ? { ...row.oauthLogin } : null);
}

function assertInstaller(session: AuthenticatedSession): void {
  if (!mcpAccess(session, companyOf(session)).canInstall) throw new AuthError("FORBIDDEN");
}

function assertInstallationAccess(session: AuthenticatedSession, orgId: string): void {
  const company = companyOf(session);
  assertInstaller(session);
  if (company && company !== orgId) throw new AuthError("FORBIDDEN");
}

function oauthInstallation(row: ServerRow, orgId: string) {
  const installation = row.installations.find((item) => item.orgId === orgId);
  if (!installation) throw new Error("NOT_FOUND");
  if (!row.template || installation.authType !== "oauth" || !installationOAuthAllowed(row)) throw new Error("VALIDATION");
  return installation;
}

export async function startInstallationOAuth(raw: unknown) {
  const session = await requireActor();
  assertInstaller(session);
  const input = parse(mcpInstallationTargetSchema, raw);
  assertInstallationAccess(session, input.orgId);
  const row = await loadRow(input.serverId);
  const installation = oauthInstallation(row, input.orgId);
  const previous = installation.oauthLogin
    ? { issuer: installation.oauthLogin.issuer, client: installation.oauthLogin.client, scope: installation.oauthLogin.scope, needsScope: installation.oauthLogin.needsScope }
    : null;
  return beginLogin(session, row, { serverId: row.id, installationId: installation.id }, previous);
}

export async function installationOAuthHandoff(raw: unknown): Promise<{ url: string }> {
  const session = await requireActor();
  assertInstaller(session);
  const input = parse(mcpInstallationTargetSchema, raw);
  assertInstallationAccess(session, input.orgId);
  const row = await loadRow(input.serverId);
  oauthInstallation(row, input.orgId);
  if (!redirectAllowed()) throw new McpError("MCP_OAUTH_APP_URL");
  return { url: new URL("/mcp", env.NEXT_PUBLIC_APP_URL).toString() };
}

function sameState(expected: string, given: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function completeMcpOAuth(raw: unknown) {
  const session = await requireActor();
  const input = parse(mcpOAuthCallbackSchema, raw);
  const store = await cookies();
  const sealed = store.get(MCP_OAUTH_PENDING_COOKIE)?.value ?? "";
  store.delete(MCP_OAUTH_PENDING_COOKIE);
  const pending = sealed ? openPending(sealed) : null;
  if (!pending || pending.userId !== session.user.id || !sameState(pending.state, input.state)) {
    throw new McpError("MCP_OAUTH_STATE");
  }
  if (!issuerAccepted(pending, input.iss)) throw new McpError("MCP_OAUTH_STATE", "issuer mismatch");
  const row = await loadRow(pending.serverId);
  const installation = pending.installationId ? row.installations.find((item) => item.id === pending.installationId) : null;
  if (pending.installationId) {
    if (!installation) throw new McpError("MCP_OAUTH_STATE", "installation changed");
    assertInstallationAccess(session, installation.orgId);
    oauthInstallation(row, installation.orgId);
  } else if (!managesMcp(session) || companyOf(session)) {
    throw new AuthError("FORBIDDEN");
  }
  if (input.error) throw new McpError(input.error === "access_denied" ? "MCP_OAUTH_DENIED" : "MCP_OAUTH_TOKEN", input.error);
  if (!input.code) throw new McpError("MCP_OAUTH_STATE");
  const record = serverRecord(row);
  if (record.url !== pending.url || record.authType !== "oauth" || record.oauthGrant !== "authorization_code") {
    throw new McpError("MCP_OAUTH_STATE", "server changed");
  }
  const grant = await mcpStep(() =>
    tokenRequest(guardedFetch(record.internal), pending.tokenEndpoint, pending.client, {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: pending.client.redirectUri,
      code_verifier: pending.verifier,
      resource: pending.resource,
    }),
  );
  const data = loginData({ ...pending, grant });
  const connectedAt = new Date();
  const target: LoginTarget = installation ? { serverId: row.id, installationId: installation.id } : { serverId: row.id };
  await storeLogin(target, data, installation ? { connectedAt, connectedById: session.user.id } : { connectedAt });
  await writeAudit({
    actor: session.user.id,
    action: installation ? "mcp_installation.oauth_connect" : "mcp_server.oauth_connect",
    objectType: "mcp_server",
    objectId: row.id,
    after: {
      ...(installation ? { orgId: installation.orgId } : {}),
      issuer: pending.issuer,
      scope: data.scope,
      registration: pending.client.registration,
    },
  });
  if (installation) {
    const result = await probe({ ...record, installationId: installation.id });
    const refreshed = result.connected ? await storeProbe(row.id, result) : await loadRow(row.id);
    return { server: scopedView(refreshed, session) };
  }
  const refreshed = await storeProbe(row.id, await probe(record));
  return { server: scopedView(refreshed, session) };
}

export async function disconnectMcpOAuth(rawId: unknown) {
  const session = await requireMcpManager();
  const id = parse(mcpServerIdSchema, rawId);
  const before = await loadRow(id);
  const revoked = await revokeAndForget({ serverId: id }, before.internal);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.oauth_disconnect",
    objectType: "mcp_server",
    objectId: id,
    before: { connected: Boolean(before.oauthLogin), issuer: before.oauthLogin?.issuer ?? "" },
    after: { revoked },
  });
  return { server: scopedView(await loadRow(id), session) };
}

export async function disconnectInstallationOAuth(raw: unknown) {
  const session = await requireActor();
  assertInstaller(session);
  const input = parse(mcpInstallationTargetSchema, raw);
  assertInstallationAccess(session, input.orgId);
  const row = await loadRow(input.serverId);
  const installation = row.installations.find((item) => item.orgId === input.orgId);
  if (!installation) throw new Error("NOT_FOUND");
  const revoked = await revokeAndForget({ serverId: row.id, installationId: installation.id }, row.internal);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_installation.oauth_disconnect",
    objectType: "mcp_server",
    objectId: row.id,
    before: { orgId: installation.orgId, connected: Boolean(installation.oauthLogin) },
    after: { revoked },
  });
  return { server: scopedView(await loadRow(row.id), session) };
}
