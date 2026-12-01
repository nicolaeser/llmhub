import { randomBytes, timingSafeEqual } from "node:crypto";
import { digest, pkceChallenge } from "@/lib/crypto";
import { env } from "@/lib/env";
import { recordOf, textOf } from "@/lib/rag/sync/files";
import { SyncError } from "@/lib/rag/sync/http";
import type { ConnectionProvider } from "@/types/knowledge";
import type { SyncHttp, SyncSecret } from "@/types/knowledge-sync";

export const KNOWLEDGE_OAUTH_CALLBACK_PATH = "/internal-api/knowledge/connections/oauth/callback";
export const OAUTH_PENDING_MS = 10 * 60_000;
export const TOKEN_SKEW_MS = 60_000;
export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"];
export const MICROSOFT_DELEGATED_SCOPES = ["offline_access", "User.Read", "Files.Read.All", "Sites.Read.All"];
export const MICROSOFT_APP_SCOPES = ["https://graph.microsoft.com/.default"];

const FATAL_GRANT_ERRORS = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "invalid_scope", "interaction_required", "consent_required"]);
const PENDING_KEYS = ["oauthState", "oauthVerifier", "oauthUser", "oauthSession", "oauthOrg", "oauthStore", "oauthIssued"] as const;

export type TokenGrant = { accessToken: string; refreshToken: string; expiresAt: number };

export function knowledgeRedirectUri(base: string = env.NEXT_PUBLIC_APP_URL): string {
  return `${base.replace(/\/+$/, "")}${KNOWLEDGE_OAUTH_CALLBACK_PATH}`;
}

export function oauthProvider(provider: ConnectionProvider): boolean {
  return provider === "google_drive" || provider === "onedrive";
}

export function usesAuthorizationCode(provider: ConnectionProvider, config: Record<string, unknown>): boolean {
  return provider === "google_drive" || (provider === "onedrive" && textOf(config.mode) !== "app");
}

function tenantOf(config: Record<string, unknown>): string {
  const tenant = textOf(config.tenantId);
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(tenant)) throw new SyncError("CONNECTION_URL_BLOCKED");
  return encodeURIComponent(tenant);
}

export function tokenEndpoint(provider: ConnectionProvider, config: Record<string, unknown>): string {
  if (provider === "google_drive") return "https://oauth2.googleapis.com/token";
  return `https://login.microsoftonline.com/${tenantOf(config)}/oauth2/v2.0/token`;
}

function authorizeEndpoint(provider: ConnectionProvider, config: Record<string, unknown>): string {
  if (provider === "google_drive") return "https://accounts.google.com/o/oauth2/v2/auth";
  return `https://login.microsoftonline.com/${tenantOf(config)}/oauth2/v2.0/authorize`;
}

export function newSignInState(connectionId: string): { state: string; verifier: string } {
  return { state: `${connectionId}.${randomBytes(32).toString("base64url")}`, verifier: randomBytes(48).toString("base64url") };
}

export function connectionOfState(state: string): string {
  const dot = state.indexOf(".");
  return dot > 0 ? state.slice(0, dot) : "";
}

export function authorizeUrl(input: {
  provider: ConnectionProvider;
  config: Record<string, unknown>;
  state: string;
  verifier: string;
  redirectUri: string;
}): string {
  const url = new URL(authorizeEndpoint(input.provider, input.config));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", textOf(input.config.clientId));
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", pkceChallenge(input.verifier));
  url.searchParams.set("code_challenge_method", "S256");
  if (input.provider === "google_drive") {
    url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
  } else {
    url.searchParams.set("scope", MICROSOFT_DELEGATED_SCOPES.join(" "));
    url.searchParams.set("response_mode", "query");
    url.searchParams.set("prompt", "select_account");
  }
  return url.toString();
}

export function withPending(
  secret: SyncSecret,
  pending: { state: string; verifier: string; userId: string; sessionId: string; orgId: string | null; storeId: string; issuedAt: number },
): SyncSecret {
  return {
    ...withoutPending(secret),
    oauthState: digest(pending.state),
    oauthVerifier: pending.verifier,
    oauthUser: pending.userId,
    oauthSession: pending.sessionId,
    oauthOrg: pending.orgId ?? "",
    oauthStore: pending.storeId,
    oauthIssued: String(pending.issuedAt),
  };
}

export function withoutPending(secret: SyncSecret): SyncSecret {
  const next = { ...secret };
  for (const key of PENDING_KEYS) delete next[key];
  return next;
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function pendingMatches(
  secret: SyncSecret,
  input: { state: string; userId: string; sessionId: string; orgId: string | null; now: number },
): boolean {
  const issued = Number(secret.oauthIssued ?? "");
  if (!secret.oauthState || !secret.oauthVerifier || !Number.isFinite(issued)) return false;
  if (input.now - issued > OAUTH_PENDING_MS || issued > input.now + 60_000) return false;
  return (
    same(secret.oauthState, digest(input.state)) &&
    same(secret.oauthUser ?? "", input.userId) &&
    same(secret.oauthSession ?? "", input.sessionId) &&
    (secret.oauthOrg ?? "") === (input.orgId ?? "")
  );
}

export function pendingStore(secret: SyncSecret, state: string): string | null {
  if (!secret.oauthState || !secret.oauthStore || !same(secret.oauthState, digest(state))) return null;
  return secret.oauthStore;
}

async function tokenRequest(http: SyncHttp, url: string, fields: Record<string, string>, now: number): Promise<TokenGrant> {
  const response = await http.request(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    accept: [400, 401],
  });
  const json = recordOf(response.json());
  if (response.status !== 200) {
    const error = textOf(json.error);
    if (response.status === 401 || FATAL_GRANT_ERRORS.has(error)) throw new SyncError("CONNECTION_NEEDS_AUTH", response.status);
    throw new SyncError("CONNECTION_REJECTED", response.status);
  }
  const accessToken = textOf(json.access_token);
  if (!accessToken) throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : Number(textOf(json.expires_in));
  return {
    accessToken,
    refreshToken: textOf(json.refresh_token),
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
  };
}

export function exchangeCode(
  http: SyncHttp,
  input: { provider: ConnectionProvider; config: Record<string, unknown>; secret: SyncSecret; code: string; verifier: string; redirectUri: string; now: number },
): Promise<TokenGrant> {
  return tokenRequest(
    http,
    tokenEndpoint(input.provider, input.config),
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      client_id: textOf(input.config.clientId),
      client_secret: input.secret.clientSecret ?? "",
      code_verifier: input.verifier,
      ...(input.provider === "onedrive" ? { scope: MICROSOFT_DELEGATED_SCOPES.join(" ") } : {}),
    },
    input.now,
  );
}

export async function renewGrant(
  http: SyncHttp,
  input: { provider: ConnectionProvider; config: Record<string, unknown>; secret: SyncSecret; now: number },
): Promise<TokenGrant> {
  const clientId = textOf(input.config.clientId);
  const clientSecret = input.secret.clientSecret ?? "";
  const url = tokenEndpoint(input.provider, input.config);
  if (!usesAuthorizationCode(input.provider, input.config)) {
    return tokenRequest(
      http,
      url,
      { grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, scope: MICROSOFT_APP_SCOPES.join(" ") },
      input.now,
    );
  }
  if (!input.secret.refreshToken) throw new SyncError("CONNECTION_NEEDS_AUTH");
  return tokenRequest(
    http,
    url,
    {
      grant_type: "refresh_token",
      refresh_token: input.secret.refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      ...(input.provider === "onedrive" ? { scope: MICROSOFT_DELEGATED_SCOPES.join(" ") } : {}),
    },
    input.now,
  );
}

export function tokenFresh(secret: SyncSecret, now: number): boolean {
  const expires = Number(secret.accessExpiresAt ?? "");
  return Boolean(secret.accessToken) && Number.isFinite(expires) && expires - TOKEN_SKEW_MS > now;
}

export function withGrant(secret: SyncSecret, grant: TokenGrant): SyncSecret {
  return {
    ...secret,
    accessToken: grant.accessToken,
    accessExpiresAt: String(grant.expiresAt),
    ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
  };
}
