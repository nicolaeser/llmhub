import "server-only";
import db from "@/lib/db/prisma";
import { requireConsoleUser } from "@/lib/oauth/actor";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logging/logger";
import {
  canIssueMcpAccess,
  issueMcpToken,
  mcpTokenKnowledgeBases,
  mcpTokenServers,
  revokeMcpAccessKey,
  selfMcpChain,
} from "@/lib/mcp/access-tokens";
import { serverReadiness } from "@/lib/mcp/readiness";
import { checkSystemPermissions, systemPermissionChoices } from "@/lib/mcp/system/access";
import { clientLogo } from "@/lib/oauth/clients";
import {
  AUTHORIZATION_CODE_TTL_MS,
  DEFAULT_OAUTH_LIFETIME,
  OAUTH_LIFETIMES,
  USED_CODE_RETENTION_MS,
} from "@/lib/oauth/constants";
import { errorRedirect } from "@/lib/oauth/authorize";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { chooseRedirectUri, redirectDisplay, withQuery } from "@/lib/oauth/redirect-uri";
import { parseResource } from "@/lib/oauth/resource";
import { newAuthorizationCode, tokenHash } from "@/lib/oauth/tokens";
import { textList } from "@/lib/utils/lists";
import { oauthConsentDecisionSchema, oauthConsentServersSchema, oauthRequestIdSchema } from "@/schemas/oauth";
import type { AuthenticatedSession } from "@/types/auth";
import type { McpEndpointScope, McpGrantableKnowledgeBase, McpGrantableServer, McpReadiness, McpTokenTarget } from "@/types/mcp";
import type { OAuthConsentAccess, OAuthConsentResult, OAuthConsentView, OAuthServerOption } from "@/types/oauth";

const DAY_MS = 24 * 60 * 60 * 1000;

const SELF: McpTokenTarget = { kind: "self" };

const NO_ACCESS: OAuthConsentAccess = { server: null, readiness: null, knowledgeBases: [], locked: true };

type OAuthConsentInput = ReturnType<typeof oauthConsentDecisionSchema.parse>;

function parsed<T>(result: { success: true; data: T } | { success: false }): T {
  if (!result.success) throw new Error("VALIDATION");
  return result.data;
}

async function openRequest(requestId: unknown) {
  const id = parsed(oauthRequestIdSchema.safeParse(requestId));
  const found = await db.orm.public.OAuthAuthorization.where({ id }).include("client").first();
  if (!found?.client || found.userId || found.codeHash || found.expiresAt <= new Date()) throw new Error("OAUTH_REQUEST_EXPIRED");
  const row = { ...found, client: found.client };
  const target = parseResource(row.resource, oauthIssuer());
  const redirectUri = chooseRedirectUri(textList(row.client.redirectUris), row.redirectUri);
  if (!target || !redirectUri) throw new Error("OAUTH_REQUEST_EXPIRED");
  return { row, endpoint: target.scope, redirectUri };
}

function servesEndpoint(endpoint: McpEndpointScope, server: McpGrantableServer): boolean {
  return endpoint.kind === "server" && server.serverId === endpoint.serverId;
}

function servesKnowledge(endpoint: McpEndpointScope, store: McpGrantableKnowledgeBase): boolean {
  if (endpoint.kind !== "kb") return false;
  return !endpoint.storeId || endpoint.storeId === store.id;
}

function lockedEndpoint(endpoint: McpEndpointScope): boolean {
  return endpoint.kind !== "kb" || Boolean(endpoint.storeId);
}

function optionOf(readiness: McpReadiness): OAuthServerOption | null {
  if (!readiness.server || !readiness.grant) return null;
  return {
    id: readiness.serverId,
    name: readiness.server.name,
    description: readiness.server.description,
    kind: readiness.server.kind,
    maxAccess: readiness.grant.maxAccess,
    usefulFrom: readiness.grant.usefulFrom,
    toolCount: readiness.grant.toolCount,
    toolsAt: readiness.grant.toolsAt,
  };
}

async function consentAccess(session: AuthenticatedSession, endpoint: McpEndpointScope): Promise<OAuthConsentAccess> {
  if (endpoint.kind === "server") {
    const readiness = await serverReadiness(await selfMcpChain(session), endpoint.serverId, endpoint.instance);
    return { server: optionOf(readiness), readiness, knowledgeBases: [], locked: true };
  }
  if (endpoint.kind === "system") return NO_ACCESS;
  const knowledgeBases = await mcpTokenKnowledgeBases(session, SELF);
  return {
    server: null,
    readiness: null,
    knowledgeBases: knowledgeBases.filter((store) => servesKnowledge(endpoint, store)),
    locked: lockedEndpoint(endpoint),
  };
}

export async function loadConsent(requestId: unknown): Promise<OAuthConsentView> {
  const session = await requireConsoleUser();
  const { row, endpoint, redirectUri } = await openRequest(requestId);
  const canIssue = canIssueMcpAccess(session);
  const [logo, access] = await Promise.all([
    clientLogo({ source: row.client.source === "metadata" ? "metadata" : "registered", logoUri: row.client.logoUri }),
    canIssue ? consentAccess(session, endpoint) : Promise.resolve(NO_ACCESS),
  ]);
  const redirect = redirectDisplay(redirectUri);
  const verified = row.client.source === "metadata";
  return {
    requestId: row.id,
    client: {
      name: row.client.name,
      clientId: row.client.id,
      uri: verified ? row.client.uri : "",
      logo,
      redirectHost: redirect.host,
      redirectScheme: redirect.scheme,
      loopback: redirect.loopback,
      verified,
    },
    endpoint,
    resource: row.resource,
    account: { name: session.user.username, email: session.user.email },
    canIssue,
    access,
    systemChoices: endpoint.kind === "system" && canIssue ? systemPermissionChoices(session) : [],
    lifetimes: OAUTH_LIFETIMES,
    defaultLifetime: DEFAULT_OAUTH_LIFETIME,
  };
}

export async function loadConsentServers(raw: unknown): Promise<OAuthConsentAccess> {
  const session = await requireConsoleUser();
  const input = parsed(oauthConsentServersSchema.safeParse(raw));
  const { endpoint } = await openRequest(input.requestId);
  if (!canIssueMcpAccess(session)) throw new Error("FORBIDDEN");
  return consentAccess(session, endpoint);
}

async function consentGrants(session: AuthenticatedSession, endpoint: McpEndpointScope, input: OAuthConsentInput) {
  const target = SELF;
  const servers = [...new Map(input.servers.map((server) => [server.id, server])).values()];
  const knowledgeStoreIds = [...new Set(input.knowledgeBases)];
  if (endpoint.kind === "system") {
    if (servers.length || knowledgeStoreIds.length) throw new Error("VALIDATION");
    const systemPermissions = checkSystemPermissions(session, input.systemPermissions, target);
    if (!systemPermissions.length) throw new Error("OAUTH_PERMISSION_REQUIRED");
    return { target, servers, knowledgeStoreIds, systemPermissions };
  }
  if (input.systemPermissions.length) throw new Error("VALIDATION");
  if (endpoint.kind === "kb") {
    if (servers.length) throw new Error("VALIDATION");
    if (!knowledgeStoreIds.length) throw new Error("OAUTH_KNOWLEDGE_REQUIRED");
    const grantable = await mcpTokenKnowledgeBases(session, target);
    const known = new Map(grantable.map((store) => [store.id, store]));
    if (knowledgeStoreIds.some((id) => !known.has(id) || !servesKnowledge(endpoint, known.get(id)!))) throw new Error("VALIDATION");
    return { target, servers, knowledgeStoreIds, systemPermissions: [] };
  }
  if (knowledgeStoreIds.length) throw new Error("VALIDATION");
  if (!servers.length) throw new Error("OAUTH_SERVER_REQUIRED");
  const grantable = await mcpTokenServers(session, target);
  const known = new Map(grantable.map((server) => [server.serverId, server]));
  if (servers.some((server) => !known.has(server.id) || !servesEndpoint(endpoint, known.get(server.id)!))) {
    throw new Error("VALIDATION");
  }
  if (servers.length !== 1) throw new Error("VALIDATION");
  if (endpoint.kind === "server" && endpoint.instance) {
    const pinned = await serverReadiness(await selfMcpChain(session), endpoint.serverId, endpoint.instance);
    if (pinned.state === "not_available") throw new Error("VALIDATION");
  }
  return { target, servers, knowledgeStoreIds, systemPermissions: [] };
}

export async function approveConsent(raw: unknown): Promise<OAuthConsentResult> {
  const session = await requireConsoleUser();
  const input = parsed(oauthConsentDecisionSchema.safeParse(raw));
  if (!canIssueMcpAccess(session)) throw new Error("FORBIDDEN");
  const { row, endpoint, redirectUri } = await openRequest(input.requestId);
  const { target, servers, knowledgeStoreIds, systemPermissions } = await consentGrants(session, endpoint, input);

  const claimedAt = new Date();
  const claimed = await db.orm.public.OAuthAuthorization.where({ id: row.id, userId: null, codeHash: null })
    .where((request) => request.expiresAt.gt(claimedAt))
    .updateAndCount({ userId: session.user.id });
  if (claimed !== 1) throw new Error("OAUTH_REQUEST_EXPIRED");

  const expiresAt = new Date(Date.now() + input.lifetimeDays * DAY_MS);
  const clientLabel = row.client.name || redirectDisplay(redirectUri).host || "OAuth client";
  let keyId = "";
  try {
    const issued = await issueMcpToken(session, {
      kind: "oauth",
      target,
      name: clientLabel.slice(0, 80),
      servers: servers.map((server) => ({ serverId: server.id, access: server.access })),
      knowledgeStoreIds,
      systemPermissions,
      expiresAt,
    });
    keyId = issued.keyId;
    const code = newAuthorizationCode();
    const codeExpiresAt = new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS);
    const grant = await db.transaction(async (tx) => {
      const created = await tx.orm.public.OAuthGrant.select("id").create({
        clientId: row.clientId,
        userId: session.user.id,
        keyId,
        resource: row.resource,
        scope: row.scope,
        expiresAt,
      });
      const linked = await tx.orm.public.OAuthAuthorization.where({ id: row.id }).updateAndCount({
        grantId: created.id,
        codeHash: tokenHash(code),
        codeExpiresAt,
        expiresAt: new Date(codeExpiresAt.getTime() + USED_CODE_RETENTION_MS),
      });
      if (linked !== 1) throw new Error("OAUTH_REQUEST_EXPIRED");
      return created;
    });
    await writeAudit({
      actor: session.user.id,
      action: "oauth.consent",
      objectType: "oauth_grant",
      objectId: grant.id,
      after: {
        clientId: row.clientId,
        clientName: row.client.name,
        redirectHost: redirectDisplay(redirectUri).host,
        resource: row.resource,
        target: SELF,
        keyId,
        servers,
        knowledgeStoreIds,
        systemPermissions,
        expiresAt: expiresAt.toISOString(),
      },
    });
    logger.info("oauth.consent_granted", { clientId: row.clientId, grantId: grant.id, endpoint: endpoint.kind });
    return { redirect: withQuery(redirectUri, { code, state: row.state, iss: oauthIssuer() }) };
  } catch (err) {
    if (keyId) await revokeMcpAccessKey(keyId, session.user.id).catch(() => false);
    await db.orm.public.OAuthAuthorization.where({ id: row.id, codeHash: null }).updateAndCount({ userId: null });
    throw err;
  }
}

export async function denyConsent(requestId: unknown): Promise<OAuthConsentResult> {
  const session = await requireConsoleUser();
  const { row, redirectUri } = await openRequest(requestId);
  const removed = await db.orm.public.OAuthAuthorization.where({ id: row.id, userId: null, codeHash: null }).deleteAndCount();
  if (!removed) throw new Error("OAUTH_REQUEST_EXPIRED");
  logger.info("oauth.consent_denied", { clientId: row.clientId, userId: session.user.id });
  return { redirect: errorRedirect(redirectUri, oauthIssuer(), "access_denied", "the user denied access", row.state) };
}
