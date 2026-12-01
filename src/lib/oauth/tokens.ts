import "server-only";
import { randomBytes, timingSafeEqual } from "node:crypto";
import db, { type Tx } from "@/lib/db/prisma";
import { digest, pkceChallenge } from "@/lib/crypto";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logging/logger";
import { knownClient } from "@/lib/oauth/clients";
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_TTL_S,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TOKEN_TTL_MS,
  resourceOf,
  scopeString,
  scopesOf,
} from "@/lib/oauth/config";
import { OAuthError } from "@/lib/oauth/errors";
import { grantHolderActive } from "@/lib/oauth/holder";
import { oauthSettings } from "@/lib/oauth/settings";

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const MAX_TOKEN_LENGTH = 256;

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export function newToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

function field(form: URLSearchParams, name: string): string {
  const values = form.getAll(name);
  if (values.length > 1) throw new OAuthError("invalid_request", `${name} was sent more than once`);
  return values[0] ?? "";
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function basicClientId(header: string | null): string | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) throw new OAuthError("invalid_client", "unsupported client authentication");
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) throw new OAuthError("invalid_client", "unsupported client authentication");
  try {
    return decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " "));
  } catch {
    throw new OAuthError("invalid_client", "unsupported client authentication");
  }
}

export function requestClientId(form: URLSearchParams, headers: Headers): string {
  const fromBody = field(form, "client_id");
  const fromHeader = basicClientId(headers.get("authorization"));
  if (fromBody && fromHeader && fromBody !== fromHeader) throw new OAuthError("invalid_request", "client_id mismatch");
  const clientId = fromBody || fromHeader || "";
  if (!clientId) throw new OAuthError("invalid_client", "client_id is required");
  if (field(form, "client_secret")) throw new OAuthError("invalid_client", "public clients must not send a client_secret");
  return clientId;
}

async function issueTokens(tx: Tx, grantId: string, scope: string, now: Date): Promise<TokenResponse> {
  const access = newToken(ACCESS_TOKEN_PREFIX);
  const refresh = newToken(REFRESH_TOKEN_PREFIX);
  await tx.orm.public.OAuthToken.createAndCount([
    { hash: digest(access), grantId, kind: "access", expiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_S * 1000), createdAt: now },
    { hash: digest(refresh), grantId, kind: "refresh", expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS), createdAt: now },
  ]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh, scope };
}

async function revokeFamily(grantId: string, reason: "code_reuse" | "refresh_reuse", clientId: string): Promise<void> {
  const removed = await db.orm.public.OAuthGrant.where({ id: grantId }).select("id", "userId", "keyId").delete();
  logger.warn("oauth.grant_family_revoked", { grantId, clientId, reason });
  await writeAudit({
    actor: "system",
    action: "oauth.family_revoke",
    objectType: "oauth_grant",
    objectId: grantId,
    before: removed ? { clientId, userId: removed.userId, keyId: removed.keyId } : { clientId },
    after: { reason },
  });
}

function checkResource(form: URLSearchParams, granted: string): void {
  const resources = form.getAll("resource");
  if (!resources.length) return;
  if (resources.length > 1 || resourceOf(resources[0]!) === null || resourceOf(resources[0]!) !== resourceOf(granted)) {
    throw new OAuthError("invalid_target", "resource does not match the grant");
  }
}

type Outcome = { tokens: TokenResponse } | { reuse: string };

async function redeemCode(form: URLSearchParams, clientId: string, now: Date): Promise<TokenResponse> {
  const code = field(form, "code");
  const verifier = field(form, "code_verifier");
  const redirectUri = field(form, "redirect_uri");
  if (!code || code.length > MAX_TOKEN_LENGTH) throw new OAuthError("invalid_grant", "invalid authorization code");
  if (!VERIFIER.test(verifier)) throw new OAuthError("invalid_grant", "code_verifier is required");
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const row = await tx.orm.public.OAuthAuthorization.where({ codeHash: digest(code) }).forUpdate().first();
    if (!row) throw new OAuthError("invalid_grant", "invalid authorization code");
    if (row.usedAt) return { reuse: row.grantId ?? "" };
    if (row.expiresAt <= now) throw new OAuthError("invalid_grant", "authorization code expired");
    if (!sameText(row.clientId, clientId)) throw new OAuthError("invalid_grant", "authorization code was issued to another client");
    if (row.redirectUri !== redirectUri) throw new OAuthError("invalid_grant", "redirect_uri does not match");
    if (!sameText(pkceChallenge(verifier), row.codeChallenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");
    checkResource(form, row.resource);
    if (!row.userId || !row.keyId || !(await grantHolderActive({ userId: row.userId, keyId: row.keyId }, tx))) {
      throw new OAuthError("invalid_grant", "the account or key behind this grant is no longer active");
    }
    const grant = await tx.orm.public.OAuthGrant.create({
      clientId: row.clientId,
      userId: row.userId,
      keyId: row.keyId,
      resource: row.resource,
      scope: row.scope,
      lastUsedAt: now,
      createdAt: now,
    });
    await tx.orm.public.OAuthAuthorization.where({ id: row.id }).updateAndCount({ usedAt: now, grantId: grant.id });
    return { tokens: await issueTokens(tx, grant.id, row.scope, now) };
  });
  if ("reuse" in outcome) {
    if (outcome.reuse) await revokeFamily(outcome.reuse, "code_reuse", clientId);
    throw new OAuthError("invalid_grant", "authorization code was already used");
  }
  logger.info("oauth.token_issued", { clientId, grant: "authorization_code" });
  return outcome.tokens;
}

async function rotateRefresh(form: URLSearchParams, clientId: string, now: Date): Promise<TokenResponse> {
  const presented = field(form, "refresh_token");
  if (!presented.startsWith(REFRESH_TOKEN_PREFIX) || presented.length > MAX_TOKEN_LENGTH) {
    throw new OAuthError("invalid_grant", "invalid refresh token");
  }
  const requested = field(form, "scope");
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const row = await tx.orm.public.OAuthToken.where({ hash: digest(presented), kind: "refresh" }).forUpdate().first();
    if (!row) throw new OAuthError("invalid_grant", "invalid refresh token");
    const grant = await tx.orm.public.OAuthGrant.where({ id: row.grantId }).first();
    if (!grant || !sameText(grant.clientId, clientId)) throw new OAuthError("invalid_grant", "invalid refresh token");
    if (row.usedAt) return { reuse: grant.id };
    if (row.expiresAt <= now) throw new OAuthError("invalid_grant", "refresh token expired");
    checkResource(form, grant.resource);
    const granted = scopesOf(grant.scope);
    let scope = grant.scope;
    if (requested) {
      const asked = requested.split(/\s+/).filter(Boolean);
      if (asked.some((item) => !granted.some((scopeItem) => scopeItem === item))) {
        throw new OAuthError("invalid_scope", "scope exceeds the grant");
      }
      scope = scopeString(asked);
    }
    if (!(await grantHolderActive({ userId: grant.userId, keyId: grant.keyId }, tx))) {
      throw new OAuthError("invalid_grant", "the account or key behind this grant is no longer active");
    }
    const claimed = await tx.orm.public.OAuthToken.where({ hash: row.hash, usedAt: null }).updateAndCount({ usedAt: now });
    if (claimed !== 1) return { reuse: grant.id };
    await tx.orm.public.OAuthGrant.where({ id: grant.id }).updateAndCount({ lastUsedAt: now });
    return { tokens: await issueTokens(tx, grant.id, scope, now) };
  });
  if ("reuse" in outcome) {
    await revokeFamily(outcome.reuse, "refresh_reuse", clientId);
    throw new OAuthError("invalid_grant", "refresh token was already used");
  }
  logger.info("oauth.token_issued", { clientId, grant: "refresh_token" });
  return outcome.tokens;
}

export async function exchangeToken(form: URLSearchParams, headers: Headers, now = new Date()): Promise<TokenResponse> {
  const settings = await oauthSettings();
  if (!settings.enabled) throw new OAuthError("access_denied", "OAuth sign-in is turned off on this hub");
  const grantType = field(form, "grant_type");
  const clientId = requestClientId(form, headers);
  const client = await knownClient(clientId);
  if (!client || client.revoked) throw new OAuthError("invalid_client", "unknown client");
  if (grantType === "authorization_code") return redeemCode(form, client.id, now);
  if (grantType === "refresh_token") return rotateRefresh(form, client.id, now);
  throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

export async function revokeToken(form: URLSearchParams, headers: Headers): Promise<void> {
  const token = field(form, "token");
  const clientId = requestClientId(form, headers);
  if (!token || token.length > MAX_TOKEN_LENGTH) return;
  const row = await db.orm.public.OAuthToken.where({ hash: digest(token) }).select("grantId").first();
  if (!row) return;
  const grant = await db.orm.public.OAuthGrant.where({ id: row.grantId }).select("id", "clientId", "userId", "keyId").first();
  if (!grant || !sameText(grant.clientId, clientId)) return;
  const removed = await db.orm.public.OAuthGrant.where({ id: grant.id }).deleteAndCount();
  if (!removed) return;
  logger.info("oauth.token_revoked", { clientId, grantId: grant.id });
  await writeAudit({
    actor: `oauth:${clientId}`,
    action: "oauth.revoke",
    objectType: "oauth_grant",
    objectId: grant.id,
    before: { clientId, userId: grant.userId, keyId: grant.keyId },
  });
}
