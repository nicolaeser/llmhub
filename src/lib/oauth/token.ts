import "server-only";
import prisma from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logging/logger";
import { revokeMcpAccessKey } from "@/lib/mcp/access-tokens";
import { allowRequest } from "@/lib/rate-limit/window";
import { findClient, touchClient } from "@/lib/oauth/clients";
import { ACCESS_TOKEN_TTL_S, MCP_SCOPE, REFRESH_TOKEN_IDLE_MS, TOKEN_LIMIT } from "@/lib/oauth/constants";
import { clientCredentials, OAuthError, singleParam } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { chooseRedirectUri } from "@/lib/oauth/redirect-uri";
import { parseResource } from "@/lib/oauth/resource";
import {
  isAuthorizationCode,
  isOAuthToken,
  isRefreshToken,
  newAccessToken,
  newRefreshToken,
  secretMatches,
  tokenHash,
  verifierMatches,
} from "@/lib/oauth/tokens";
import type { OAuthClientRecord, OAuthTokenSet } from "@/types/oauth";

const REFRESH_REUSE_GRACE_MS = 10_000;

async function authenticateClient(req: Request, params: URLSearchParams): Promise<OAuthClientRecord> {
  const credentials = clientCredentials(req, params);
  const client = await findClient(credentials.clientId);
  if (!client) throw new OAuthError("invalid_client", "unknown client", 401);
  if (client.tokenAuthMethod === "none") {
    if (credentials.secret) throw new OAuthError("invalid_client", "this client has no secret", 401);
    return client;
  }
  if (!secretMatches(credentials.secret, client.secretHash)) {
    throw new OAuthError("invalid_client", "client authentication failed", 401);
  }
  return client;
}

function matchingResource(params: URLSearchParams, granted: string): void {
  const requested = params.getAll("resource");
  if (!requested.length) return;
  const issuer = oauthIssuer();
  const parsed = requested.length === 1 ? parseResource(requested[0]!, issuer) : null;
  if (!parsed || parsed.resource !== granted) {
    throw new OAuthError("invalid_target", "resource does not match the authorized MCP endpoint");
  }
}

export async function revokeGrant(grantId: string, actor: string, reason: string): Promise<boolean> {
  const grant = await prisma.oAuthGrant.findUnique({ where: { id: grantId }, select: { id: true, keyId: true, clientId: true } });
  if (!grant) return false;
  const revoked = await revokeMcpAccessKey(grant.keyId, actor);
  await prisma.oAuthGrant.deleteMany({ where: { id: grant.id } });
  await writeAudit({
    actor,
    action: "oauth.revoke",
    objectType: "oauth_grant",
    objectId: grant.id,
    after: { clientId: grant.clientId, keyId: grant.keyId, reason },
  });
  return revoked;
}

async function issueTokens(grant: { id: string; expiresAt: Date }): Promise<OAuthTokenSet> {
  const now = Date.now();
  const access = newAccessToken();
  const refresh = newRefreshToken();
  const accessUntil = Math.min(now + ACCESS_TOKEN_TTL_S * 1000, grant.expiresAt.getTime());
  const refreshUntil = Math.min(now + REFRESH_TOKEN_IDLE_MS, grant.expiresAt.getTime());
  await prisma.oAuthToken.createMany({
    data: [
      { grantId: grant.id, kind: "access", hash: tokenHash(access), expiresAt: new Date(accessUntil) },
      { grantId: grant.id, kind: "refresh", hash: tokenHash(refresh), expiresAt: new Date(refreshUntil) },
    ],
  });
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.max(1, Math.floor((accessUntil - now) / 1000)),
    refresh_token: refresh,
    scope: MCP_SCOPE,
  };
}

async function exchangeCode(client: OAuthClientRecord, params: URLSearchParams): Promise<OAuthTokenSet> {
  const code = singleParam(params, "code");
  const verifier = singleParam(params, "code_verifier");
  const redirectUri = singleParam(params, "redirect_uri");
  if (!code || !verifier) throw new OAuthError("invalid_request", "code and code_verifier are required");
  if (!isAuthorizationCode(code)) throw new OAuthError("invalid_grant", "invalid authorization code");
  const row = await prisma.oAuthAuthorization.findUnique({
    where: { codeHash: tokenHash(code) },
    include: { grant: { select: { id: true, expiresAt: true } } },
  });
  if (!row || !row.grant || row.clientId !== client.id) throw new OAuthError("invalid_grant", "invalid authorization code");
  if (row.usedAt) {
    await revokeGrant(row.grant.id, "oauth", "code_reuse");
    logger.warn("oauth.code_reuse", { clientId: client.id, grantId: row.grant.id });
    throw new OAuthError("invalid_grant", "authorization code was already used");
  }
  if (!row.codeExpiresAt || row.codeExpiresAt <= new Date()) throw new OAuthError("invalid_grant", "authorization code expired");
  if (row.redirectUri ? redirectUri !== row.redirectUri : redirectUri && chooseRedirectUri(client.redirectUris, redirectUri) === null) {
    throw new OAuthError("invalid_grant", "redirect_uri must match the authorization request");
  }
  if (!verifierMatches(verifier, row.codeChallenge)) throw new OAuthError("invalid_grant", "code_verifier does not match");
  matchingResource(params, row.resource);
  const claimed = await prisma.oAuthAuthorization.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (claimed.count !== 1) {
    await revokeGrant(row.grant.id, "oauth", "code_reuse");
    throw new OAuthError("invalid_grant", "authorization code was already used");
  }
  const tokens = await issueTokens(row.grant);
  await writeAudit({
    actor: row.userId ?? "oauth",
    action: "oauth.token_issue",
    objectType: "oauth_grant",
    objectId: row.grant.id,
    after: { clientId: client.id, resource: row.resource },
  });
  return tokens;
}

async function rotateRefresh(client: OAuthClientRecord, params: URLSearchParams): Promise<OAuthTokenSet> {
  const refresh = singleParam(params, "refresh_token");
  if (!refresh) throw new OAuthError("invalid_request", "refresh_token is required");
  if (!isRefreshToken(refresh)) throw new OAuthError("invalid_grant", "invalid refresh token");
  const row = await prisma.oAuthToken.findUnique({
    where: { hash: tokenHash(refresh) },
    include: { grant: { select: { id: true, clientId: true, resource: true, expiresAt: true } } },
  });
  if (!row || row.kind !== "refresh" || row.grant.clientId !== client.id) throw new OAuthError("invalid_grant", "invalid refresh token");
  const now = new Date();
  if (row.usedAt) {
    if (now.getTime() - row.usedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
      await revokeGrant(row.grant.id, "oauth", "refresh_reuse");
      logger.warn("oauth.refresh_reuse", { clientId: client.id, grantId: row.grant.id });
    }
    throw new OAuthError("invalid_grant", "refresh token was already used");
  }
  if (row.expiresAt <= now || row.grant.expiresAt <= now) throw new OAuthError("invalid_grant", "refresh token expired");
  matchingResource(params, row.grant.resource);
  const claimed = await prisma.oAuthToken.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count !== 1) throw new OAuthError("invalid_grant", "refresh token was already used");
  return issueTokens(row.grant);
}

export async function tokenEndpoint(req: Request, params: URLSearchParams, clientKey: string): Promise<OAuthTokenSet> {
  if (!(await allowRequest(`oauth-token:${clientKey}`, TOKEN_LIMIT.perClient, TOKEN_LIMIT.windowMs))) throw new Error("RATE_LIMITED");
  const grantType = singleParam(params, "grant_type");
  const client = await authenticateClient(req, params);
  let tokens: OAuthTokenSet;
  if (grantType === "authorization_code") tokens = await exchangeCode(client, params);
  else if (grantType === "refresh_token") tokens = await rotateRefresh(client, params);
  else throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
  await touchClient(client.id);
  return tokens;
}

export async function revocationEndpoint(req: Request, params: URLSearchParams, clientKey: string): Promise<void> {
  if (!(await allowRequest(`oauth-revoke:${clientKey}`, TOKEN_LIMIT.perClient, TOKEN_LIMIT.windowMs))) throw new Error("RATE_LIMITED");
  const client = await authenticateClient(req, params);
  const token = singleParam(params, "token");
  if (!token) throw new OAuthError("invalid_request", "token is required");
  if (!isOAuthToken(token)) return;
  const row = await prisma.oAuthToken.findUnique({
    where: { hash: tokenHash(token) },
    select: { id: true, kind: true, grant: { select: { id: true, clientId: true } } },
  });
  if (!row || row.grant.clientId !== client.id) return;
  if (row.kind === "refresh") await revokeGrant(row.grant.id, "oauth", "client_revoked");
  else await prisma.oAuthToken.deleteMany({ where: { id: row.id } });
}
