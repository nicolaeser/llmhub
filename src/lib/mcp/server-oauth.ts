import "server-only";
import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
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
import { canConnectPersonalMcp, managesMcp, mcpAccess, requireMcpManager } from "@/lib/mcp/scope";
import { assertUrl, parse } from "@/lib/mcp/server-input";
import { probe, recordCheck, rememberProbedConnection, storeProbe, storeTools } from "@/lib/mcp/server-probe";
import { loadRow, loadVisibleRow, scopedView, type ServerRow } from "@/lib/mcp/server-view";
import { credentialFallbackOf, credentialModeOf, installationOAuthAllowed, instanceTarget, serverRecord } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import { forgetUpstreamCredential } from "@/lib/mcp/upstream";
import { env } from "@/lib/env";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { mcpInstallationTargetSchema, mcpOAuthCallbackSchema, mcpPersonalTargetSchema, mcpServerIdSchema } from "@/schemas/mcp";
import { mcpInstanceTargetSchema } from "@/schemas/mcp-instances";
import { assertInstanceEditor, instanceScopeOf, requireInstanceEditor } from "@/lib/mcp/instances";
import { personalInstanceTarget } from "@/lib/mcp/personal-credentials";
import type { AuthenticatedSession } from "@/types/auth";
import type { McpOAuthClient, McpServerRecord } from "@/types/mcp";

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

function tryOpenClient(rawIssuer: string, rawClient: string, issuer: string, redirectUri: string): McpOAuthClient | null {
  if (rawIssuer !== issuer) return null;
  const opened = openClient(rawClient);
  return opened && opened.registration !== "manual" && opened.redirectUri === redirectUri ? opened : null;
}

function reusableClient(row: ServerRow, issuer: string, redirectUri: string, previous: PreviousLogin): McpOAuthClient | null {
  if (previous) {
    const own = tryOpenClient(previous.issuer, previous.client, issuer, redirectUri);
    if (own) return own;
  }
  if (row.oauthLogin) {
    const shared = tryOpenClient(row.oauthLogin.issuer, row.oauthLogin.client, issuer, redirectUri);
    if (shared) return shared;
  }
  for (const installation of row.installations) {
    if (!installation.oauthLogin) continue;
    const inst = tryOpenClient(installation.oauthLogin.issuer, installation.oauthLogin.client, issuer, redirectUri);
    if (inst) return inst;
  }
  for (const credential of row.userCredentials ?? []) {
    if (!credential.oauthLogin) continue;
    const personal = tryOpenClient(credential.oauthLogin.issuer, credential.oauthLogin.client, issuer, redirectUri);
    if (personal) return personal;
  }
  return null;
}

function probeTarget(record: McpServerRecord, row: ServerRow, installationId: string | null): McpServerRecord {
  return installationId ? instanceTarget(serverRecord(row), installationId, record.url) : record;
}

function instanceUrl(row: ServerRow, installationId: string | null | undefined): string {
  const instance = installationId ? row.installations.find((item) => item.id === installationId) : null;
  return instance?.baseUrl || row.url;
}

async function beginLogin(session: AuthenticatedSession, row: ServerRow, target: LoginTarget, previous: PreviousLogin, url = row.url) {
  const record = { ...serverRecord(row), url };
  if (record.authType !== "oauth" || record.oauthGrant !== "authorization_code") throw new Error("VALIDATION");
  if (!redirectAllowed()) throw new McpError("MCP_OAUTH_APP_URL");
  assertUrl(record.url, record.internal);
  const fetch = guardedFetch(record.internal);
  const previousScope = mergeScopes(previous?.scope ?? "", previous?.needsScope ?? "");
  const discovery = await mcpStep(() => discoverOAuth({ url: record.url, scopes: record.oauthScopes, previousScope, offline: true }, fetch));
  const { server } = discovery;
  if (!server.authorizationEndpoint) throw new McpError("MCP_OAUTH_UNSUPPORTED", "authorization endpoint");
  if (!server.codeChallengeMethods.includes("S256")) throw new McpError("MCP_OAUTH_UNSUPPORTED", "PKCE S256");
  assertEndpoint(server.authorizationEndpoint, record.internal);
  const redirectUri = mcpOAuthRedirectUri();
  const reusable = reusableClient(row, server.issuer, redirectUri, previous);
  const client = record.oauthClientId
    ? manualClient({ clientId: record.oauthClientId, sealedSecret: record.authSecret, redirectUri }, server)
    : (reusable ?? (await mcpStep(() => registerClient({ server, scope: discovery.scope, redirectUri }, fetch))));
  const pending = newPending({
    serverId: row.id,
    installationId: target.installationId ?? "",
    ...(target.credentialId ? { credentialId: target.credentialId } : {}),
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

function allowsCompanyOAuth(row: ServerRow): boolean {
  const mode = credentialModeOf(row);
  return mode === "company" || (mode === "person" && credentialFallbackOf(row.credentialFallback) === "company");
}

function oauthInstallation(row: ServerRow, orgId: string) {
  const installation = row.installations.find((item) => item.orgId === orgId);
  if (!installation) throw new Error("NOT_FOUND");
  return oauthInstance(row, installation);
}

function oauthInstance<T extends ServerRow["installations"][number]>(row: ServerRow, installation: T): T {
  if (installation.orgId && !allowsCompanyOAuth(row)) throw new Error("VALIDATION");
  if (installation.authType !== "oauth" || !installationOAuthAllowed(row)) throw new Error("VALIDATION");
  return installation;
}

function previousOf(login: { issuer: string; client: string; scope: string; needsScope: string } | null): PreviousLogin {
  return login ? { issuer: login.issuer, client: login.client, scope: login.scope, needsScope: login.needsScope } : null;
}

export async function startInstanceOAuth(raw: unknown) {
  const session = await requireInstanceEditor();
  const input = parse(mcpInstanceTargetSchema, raw);
  const row = await loadVisibleRow(input.serverId, companyOf(session));
  const found = row.installations.find((item) => item.id === input.instanceId);
  if (!found) throw new Error("NOT_FOUND");
  assertInstanceEditor(session, found.orgId);
  const installation = oauthInstance(row, found);
  return beginLogin(
    session,
    row,
    { serverId: row.id, installationId: installation.id },
    previousOf(installation.oauthLogin),
    instanceUrl(row, installation.id),
  );
}

export async function disconnectInstanceOAuth(raw: unknown) {
  const session = await requireInstanceEditor();
  const input = parse(mcpInstanceTargetSchema, raw);
  const row = await loadVisibleRow(input.serverId, companyOf(session));
  const installation = row.installations.find((item) => item.id === input.instanceId);
  if (!installation) throw new Error("NOT_FOUND");
  assertInstanceEditor(session, installation.orgId);
  const revoked = await revokeAndForget({ serverId: row.id, installationId: installation.id }, row.internal);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_instance.oauth_disconnect",
    objectType: "mcp_server",
    objectId: row.id,
    before: {
      instanceId: installation.id,
      scope: instanceScopeOf(installation),
      orgId: installation.orgId,
      connected: Boolean(installation.oauthLogin),
    },
    after: { revoked },
  });
  return { server: scopedView(await loadRow(row.id), session) };
}

export async function startInstallationOAuth(raw: unknown) {
  const session = await requireActor();
  assertInstaller(session);
  const input = parse(mcpInstallationTargetSchema, raw);
  assertInstallationAccess(session, input.orgId);
  const row = await loadRow(input.serverId);
  const installation = oauthInstallation(row, input.orgId);
  return beginLogin(
    session,
    row,
    { serverId: row.id, installationId: installation.id },
    previousOf(installation.oauthLogin),
    instanceUrl(row, installation.id),
  );
}

export async function installationOAuthHandoff(raw: unknown): Promise<{ url: string }> {
  const session = await requireActor();
  assertInstaller(session);
  const input = parse(mcpInstallationTargetSchema, raw);
  assertInstallationAccess(session, input.orgId);
  const row = await loadRow(input.serverId);
  oauthInstallation(row, input.orgId);
  if (!redirectAllowed()) throw new McpError("MCP_OAUTH_APP_URL");
  const url = new URL(`/mcp/${encodeURIComponent(row.id)}`, env.NEXT_PUBLIC_APP_URL);
  url.searchParams.set("tab", "connection");
  return { url: url.toString() };
}

export async function startPersonalMcpOAuth(rawTarget: unknown) {
  const session = await requireActor();
  if (!canConnectPersonalMcp(session)) throw new AuthError("FORBIDDEN");
  const input = parse(mcpPersonalTargetSchema, rawTarget);
  const company = companyOf(session);
  const row = await loadVisibleRow(input.serverId, company);
  if (credentialModeOf(row) !== "person") throw new Error("MCP_PERSONAL_NOT_ALLOWED");
  if (!row.enabled || !installationOAuthAllowed(row)) throw new Error("VALIDATION");
  const target = await personalInstanceTarget(row.id, input.instanceId, company);
  const owned = { serverId: row.id, userId: session.user.id, instanceKey: target.instanceKey };
  await db.transaction(async (tx) => {
    const created = await tx.orm.public.McpUserCredential.createAndCount(
      [{ ...owned, installationId: target.installationId, memberId: null, enabled: true, authType: "oauth", authHeader: "", authSecret: "" }],
      { onConflict: "skip", conflictOn: ["serverId", "userId", "instanceKey"] },
    );
    if (!created) {
      await tx.orm.public.McpUserCredential.where(owned).updateAndCount({
        enabled: true,
        authType: "oauth",
        authHeader: "",
        authSecret: "",
      });
    }
  });
  const credential = await db.orm.public.McpUserCredential.where(owned)
    .select("id")
    .include("oauthLogin", (login) => login.select("issuer", "client", "scope", "needsScope"))
    .first();
  if (!credential) throw new Error("NOT_FOUND");
  return beginLogin(
    session,
    row,
    { serverId: row.id, credentialId: credential.id },
    previousOf(credential.oauthLogin),
    instanceUrl(row, target.installationId),
  );
}

export async function disconnectPersonalMcpOAuth(rawTarget: unknown) {
  const session = await requireActor();
  if (!canConnectPersonalMcp(session)) throw new AuthError("FORBIDDEN");
  const input = parse(mcpPersonalTargetSchema, rawTarget);
  const company = companyOf(session);
  const row = await loadVisibleRow(input.serverId, company);
  const target = await personalInstanceTarget(row.id, input.instanceId, company);
  const credential = await db.orm.public.McpUserCredential.where({ serverId: row.id, userId: session.user.id, instanceKey: target.instanceKey })
    .select("id")
    .include("oauthLogin", (login) => login.select("status"))
    .first();
  if (credential) {
    const revoked = await revokeAndForget({ serverId: row.id, credentialId: credential.id }, row.internal);
    forgetUpstreamCredential(row.id, credential.id);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_personal_credential.oauth_disconnect",
      objectType: "mcp_server",
      objectId: row.id,
      before: { userId: session.user.id, instanceId: target.installationId, connected: Boolean(credential.oauthLogin) },
      after: { revoked },
    });
  }
  return { server: scopedView(await loadRow(row.id), session) };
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
  let row: ServerRow;
  let installation: ServerRow["installations"][number] | null = null;
  let personalCredentialId = "";
  let personalInstanceId: string | null = null;
  let expectedUrl: string;
  if (pending.credentialId) {
    if (!canConnectPersonalMcp(session)) throw new AuthError("FORBIDDEN");
    row = await loadVisibleRow(pending.serverId, companyOf(session));
    if (credentialModeOf(row) !== "person" || !row.enabled || !installationOAuthAllowed(row)) {
      throw new McpError("MCP_OAUTH_STATE", "server changed");
    }
    const own = await db.orm.public.McpUserCredential.where({
      id: pending.credentialId,
      serverId: row.id,
      userId: session.user.id,
    })
      .select("id", "installationId")
      .first();
    if (!own) throw new McpError("MCP_OAUTH_STATE", "credential changed");
    if (own.installationId) {
      const instance = row.installations.find((item) => item.id === own.installationId);
      const company = companyOf(session);
      if (!instance || (instance.orgId && instance.orgId !== company)) throw new McpError("MCP_OAUTH_STATE", "instance changed");
    }
    personalCredentialId = own.id;
    personalInstanceId = own.installationId;
    expectedUrl = instanceUrl(row, own.installationId);
  } else {
    row = await loadRow(pending.serverId);
    installation = pending.installationId ? (row.installations.find((item) => item.id === pending.installationId) ?? null) : null;
    if (pending.installationId) {
      if (!installation) throw new McpError("MCP_OAUTH_STATE", "installation changed");
      assertInstanceEditor(session, installation.orgId);
      oauthInstance(row, installation);
    } else if (!managesMcp(session) || companyOf(session)) {
      throw new AuthError("FORBIDDEN");
    }
    expectedUrl = instanceUrl(row, installation?.id);
  }
  if (input.error) throw new McpError(input.error === "access_denied" ? "MCP_OAUTH_DENIED" : "MCP_OAUTH_TOKEN", input.error);
  if (!input.code) throw new McpError("MCP_OAUTH_STATE");
  const record = { ...serverRecord(row), url: expectedUrl };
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
  if (personalCredentialId) {
    await storeLogin({ serverId: row.id, credentialId: personalCredentialId }, data, { connectedAt });
    await db.orm.public.McpUserCredential.where({ id: personalCredentialId }).updateAndCount({
      enabled: true,
      authType: "oauth",
      authHeader: "",
      authSecret: "",
    });
    forgetUpstreamCredential(row.id, personalCredentialId);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_personal_credential.oauth_connect",
      objectType: "mcp_server",
      objectId: row.id,
      after: {
        userId: session.user.id,
        issuer: pending.issuer,
        scope: data.scope,
        registration: pending.client.registration,
      },
    });
    const personalTarget = probeTarget(record, row, personalInstanceId);
    const result = await probe({ ...personalTarget, credentialId: personalCredentialId });
    await recordCheck({ kind: "personal", id: personalCredentialId }, result);
    rememberProbedConnection(personalTarget, result);
    if (!personalInstanceId && managesMcp(session) && !companyOf(session)) await storeTools(row.id, result);
    return { server: scopedView(await loadRow(row.id), session), instanceId: personalInstanceId };
  }
  const target: LoginTarget = installation ? { serverId: row.id, installationId: installation.id } : { serverId: row.id };
  await storeLogin(target, data, installation ? { connectedAt, connectedById: session.user.id } : { connectedAt });
  await writeAudit({
    actor: session.user.id,
    action: installation ? (installation.orgId ? "mcp_installation.oauth_connect" : "mcp_instance.oauth_connect") : "mcp_server.oauth_connect",
    objectType: "mcp_server",
    objectId: row.id,
    after: {
      ...(installation ? { orgId: installation.orgId, instanceId: installation.id } : {}),
      issuer: pending.issuer,
      scope: data.scope,
      registration: pending.client.registration,
    },
  });
  if (installation) {
    const instanceRecord = { ...probeTarget(record, row, installation.id), installationId: installation.id };
    const result = await probe(instanceRecord);
    await recordCheck({ kind: "installation", id: installation.id }, result);
    rememberProbedConnection(instanceRecord, result);
    return { server: scopedView(await loadRow(row.id), session), instanceId: installation.id };
  }
  const refreshed = await storeProbe(row.id, await probe(record));
  return { server: scopedView(refreshed, session), instanceId: null };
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
