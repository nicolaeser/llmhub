import { randomBytes, timingSafeEqual } from "node:crypto";
import { digest, pkceChallenge } from "@/lib/crypto";
import { env } from "@/lib/env";
import { listOf, recordOf, stringsOf, textOf } from "@/lib/rag/sync/files";
import { SyncError, basicAuth } from "@/lib/rag/sync/http";
import { CLIENT_ASSERTION_TYPE, JWT_BEARER_GRANT, clientAssertion, parseServiceAccount, serviceAssertion } from "@/lib/rag/sync/jwt";
import {
  ATLASSIAN_RESOURCES_URL,
  CLOUD_ID_PATTERN,
  GOOGLE_TOKEN_URL,
  descriptorFor,
  requestedScopes,
  type OAuthDescriptor,
} from "@/lib/rag/sync/oauth-providers";
import { authModeOf } from "@/schemas/knowledge-sync";
import type { ConnectionAuthMode, ConnectionProvider, ConnectionSite } from "@/types/knowledge";
import type { SyncHttp, SyncSecret } from "@/types/knowledge-sync";

export const KNOWLEDGE_OAUTH_CALLBACK_PATH = "/internal-api/knowledge/connections/oauth/callback";
export const OAUTH_PENDING_MS = 10 * 60_000;
export const TOKEN_SKEW_MS = 60_000;
export const REVOKE_TIMEOUT_MS = 5000;
export const NEVER_EXPIRES = "never";
export const MAX_SITES = 50;

const FATAL_GRANT_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_scope",
  "interaction_required",
  "consent_required",
  "bad_refresh_token",
  "bad_verification_code",
  "incorrect_client_credentials",
]);
const PENDING_KEYS = ["oauthState", "oauthVerifier", "oauthUser", "oauthSession", "oauthOrg", "oauthStore", "oauthIssued"] as const;
const GRANT_KEYS = ["accessToken", "accessExpiresAt", "refreshToken", "refreshExpiresAt"] as const;
const TOKEN_ERROR_STATUS = [400, 401, 403];
const REVOKE_ACCEPT = [400, 401, 403, 404, 422];

export type TokenGrant = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  scopes: string[];
  account: string;
};

export type OAuthTarget = { provider: ConnectionProvider; authType: string; config: Record<string, unknown> };

export type RevocationOutcome = "revoked" | "failed" | "unsupported" | "none";

export function knowledgeRedirectUri(base: string = env.NEXT_PUBLIC_APP_URL): string {
  return `${base.replace(/\/+$/, "")}${KNOWLEDGE_OAUTH_CALLBACK_PATH}`;
}

export function modeOf(target: OAuthTarget): ConnectionAuthMode {
  return authModeOf(target.provider, target.authType, target.config);
}

export function usesAuthorizationCode(target: OAuthTarget): boolean {
  return modeOf(target) === "oauth";
}

function descriptorOf(target: OAuthTarget): OAuthDescriptor {
  const descriptor = descriptorFor(target.provider, target.config);
  if (!descriptor) throw new Error("VALIDATION");
  return descriptor;
}

export function tokenTransportInternal(target: OAuthTarget, internal: boolean): boolean {
  return internal && (descriptorFor(target.provider, target.config)?.selfHosted ?? false);
}

export function newSignInState(connectionId: string): { state: string; verifier: string } {
  return { state: `${connectionId}.${randomBytes(32).toString("base64url")}`, verifier: randomBytes(48).toString("base64url") };
}

export function connectionOfState(state: string): string {
  const dot = state.indexOf(".");
  return dot > 0 ? state.slice(0, dot) : "";
}

export function authorizeUrl(input: { target: OAuthTarget; state: string; verifier: string; redirectUri: string }): string {
  const descriptor = descriptorOf(input.target);
  const url = new URL(descriptor.authorizeUrl(input.target.config));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", textOf(input.target.config.clientId));
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  const scopes = requestedScopes(input.target.provider, "oauth", input.target.config);
  if (descriptor.scopes && scopes.length) url.searchParams.set("scope", scopes.join(descriptor.scopeSeparator));
  if (descriptor.pkce) {
    url.searchParams.set("code_challenge", pkceChallenge(input.verifier));
    url.searchParams.set("code_challenge_method", "S256");
  }
  for (const [key, value] of Object.entries(descriptor.authorizeParams(input.target.config))) url.searchParams.set(key, value);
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

export function withoutGrant(secret: SyncSecret): SyncSecret {
  const next = withoutPending(secret);
  for (const key of GRANT_KEYS) delete next[key];
  return next;
}

export function hasGrant(secret: SyncSecret): boolean {
  return Boolean(secret.accessToken || secret.refreshToken);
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

function seconds(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(textOf(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function scopesOf(value: unknown): string[] {
  if (Array.isArray(value)) return stringsOf(value);
  return textOf(value)
    .split(/[\s,]+/)
    .filter(Boolean);
}

function grantOf(
  descriptor: OAuthDescriptor | null,
  json: Record<string, unknown>,
  now: number,
  status: number,
  accessExpires: boolean,
): TokenGrant {
  const accessToken = textOf(json.access_token);
  if (!accessToken) throw new SyncError("CONNECTION_RESPONSE_INVALID", status);
  const expiresIn = seconds(json.expires_in);
  const refreshIn = seconds(json.refresh_token_expires_in);
  const refreshToken = textOf(json.refresh_token);
  return {
    accessToken,
    refreshToken,
    expiresAt: expiresIn ? now + expiresIn * 1000 : accessExpires || refreshToken ? now + 3600_000 : null,
    refreshExpiresAt: refreshToken && refreshIn ? now + refreshIn * 1000 : null,
    scopes: scopesOf(json.scope),
    account: descriptor?.accountField ? textOf(json[descriptor.accountField]).slice(0, 200) : "",
  };
}

type TokenCall = { url: string; fields: Record<string, string>; headers?: Record<string, string>; body: "form" | "json" };

async function tokenRequest(
  http: SyncHttp,
  call: TokenCall,
  descriptor: OAuthDescriptor | null,
  now: number,
  accessExpires: boolean,
): Promise<TokenGrant> {
  const response = await http.request(call.url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": call.body === "json" ? "application/json" : "application/x-www-form-urlencoded",
      ...call.headers,
    },
    body: call.body === "json" ? JSON.stringify(call.fields) : new URLSearchParams(call.fields).toString(),
    accept: TOKEN_ERROR_STATUS,
  });
  const json = recordOf(response.json());
  const error = textOf(json.error);
  if (response.status !== 200 || error) {
    if (response.status === 401 || FATAL_GRANT_ERRORS.has(error)) throw new SyncError("CONNECTION_NEEDS_AUTH", response.status);
    throw new SyncError("CONNECTION_REJECTED", response.status);
  }
  return grantOf(descriptor, json, now, response.status, accessExpires);
}

function clientAuth(descriptor: OAuthDescriptor, config: Record<string, unknown>, secret: SyncSecret): Pick<TokenCall, "fields" | "headers"> {
  const clientId = textOf(config.clientId);
  const clientSecret = secret.clientSecret ?? "";
  if (descriptor.clientAuth === "basic") return { fields: {}, headers: { authorization: basicAuth(clientId, clientSecret) } };
  return { fields: { client_id: clientId, client_secret: clientSecret } };
}

export function exchangeCode(
  http: SyncHttp,
  input: { target: OAuthTarget; secret: SyncSecret; code: string; verifier: string; redirectUri: string; now: number },
): Promise<TokenGrant> {
  const descriptor = descriptorOf(input.target);
  const auth = clientAuth(descriptor, input.target.config, input.secret);
  const scopes = requestedScopes(input.target.provider, "oauth", input.target.config);
  return tokenRequest(
    http,
    {
      url: descriptor.tokenUrl(input.target.config),
      body: descriptor.tokenBody,
      headers: auth.headers,
      fields: {
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        ...auth.fields,
        ...(descriptor.pkce ? { code_verifier: input.verifier } : {}),
        ...(descriptor.scopeOnToken && scopes.length ? { scope: scopes.join(descriptor.scopeSeparator) } : {}),
      },
    },
    descriptor,
    input.now,
    false,
  );
}

function appGrant(
  http: SyncHttp,
  input: { target: OAuthTarget; secret: SyncSecret; now: number },
  mode: ConnectionAuthMode,
): Promise<TokenGrant> {
  const descriptor = descriptorOf(input.target);
  const url = descriptor.tokenUrl(input.target.config);
  const clientId = textOf(input.target.config.clientId);
  const scope = requestedScopes(input.target.provider, mode, input.target.config).join(" ");
  if (mode === "app_certificate") {
    const privateKey = input.secret.privateKey ?? "";
    const thumbprint = textOf(input.target.config.thumbprint);
    let assertion: string;
    try {
      assertion = clientAssertion({ clientId, audience: url, privateKey, thumbprint, now: input.now });
    } catch {
      throw new SyncError("CONNECTION_REJECTED");
    }
    return tokenRequest(
      http,
      {
        url,
        body: "form",
        fields: {
          grant_type: "client_credentials",
          client_id: clientId,
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          client_assertion: assertion,
          scope,
        },
      },
      descriptor,
      input.now,
      true,
    );
  }
  return tokenRequest(
    http,
    {
      url,
      body: "form",
      fields: { grant_type: "client_credentials", client_id: clientId, client_secret: input.secret.clientSecret ?? "", scope },
    },
    descriptor,
    input.now,
    true,
  );
}

function serviceAccountGrant(http: SyncHttp, input: { target: OAuthTarget; secret: SyncSecret; now: number }): Promise<TokenGrant> {
  const key = parseServiceAccount(input.secret.serviceAccountKey ?? "");
  if (!key) throw new SyncError("CONNECTION_REJECTED");
  const scopes = requestedScopes(input.target.provider, "service_account", input.target.config);
  const assertion = serviceAssertion({ key, audience: GOOGLE_TOKEN_URL, scopes, subject: textOf(input.target.config.subject), now: input.now });
  return tokenRequest(http, { url: GOOGLE_TOKEN_URL, body: "form", fields: { grant_type: JWT_BEARER_GRANT, assertion } }, null, input.now, true);
}

export async function renewGrant(
  http: SyncHttp,
  input: { target: OAuthTarget; secret: SyncSecret; now: number; redirectUri?: string },
): Promise<TokenGrant> {
  const mode = modeOf(input.target);
  if (mode === "static") throw new Error("VALIDATION");
  if (mode === "service_account") return serviceAccountGrant(http, input);
  if (mode === "app_secret" || mode === "app_certificate") return appGrant(http, input, mode);
  if (!input.secret.refreshToken) throw new SyncError("CONNECTION_NEEDS_AUTH");
  const descriptor = descriptorOf(input.target);
  const auth = clientAuth(descriptor, input.target.config, input.secret);
  const scopes = requestedScopes(input.target.provider, "oauth", input.target.config);
  return tokenRequest(
    http,
    {
      url: descriptor.tokenUrl(input.target.config),
      body: descriptor.tokenBody,
      headers: auth.headers,
      fields: {
        grant_type: "refresh_token",
        refresh_token: input.secret.refreshToken,
        ...auth.fields,
        ...(descriptor.scopeOnToken && scopes.length ? { scope: scopes.join(descriptor.scopeSeparator) } : {}),
        ...(descriptor.redirectOnRefresh ? { redirect_uri: input.redirectUri ?? knowledgeRedirectUri() } : {}),
      },
    },
    descriptor,
    input.now,
    false,
  );
}

export function revocationPrefersAccess(target: OAuthTarget): boolean {
  return usesAuthorizationCode(target) && descriptorFor(target.provider, target.config)?.revocation?.prefer === "access";
}

export async function revokeGrant(http: SyncHttp, input: { target: OAuthTarget; secret: SyncSecret }): Promise<RevocationOutcome> {
  if (!usesAuthorizationCode(input.target)) return "unsupported";
  const spec = descriptorFor(input.target.provider, input.target.config)?.revocation ?? null;
  if (!spec) return hasGrant(input.secret) ? "unsupported" : "none";
  const refresh = spec.prefer === "refresh" && Boolean(input.secret.refreshToken);
  const token = refresh ? (input.secret.refreshToken ?? "") : (input.secret.accessToken ?? "");
  if (!token) return "none";
  const clientId = textOf(input.target.config.clientId);
  const clientSecret = input.secret.clientSecret ?? "";
  const fields: Record<string, string> = {
    [spec.tokenField]: token,
    ...(spec.typeHint ? { token_type_hint: refresh ? "refresh_token" : "access_token" } : {}),
    ...(spec.clientAuth === "body" ? { client_id: clientId, client_secret: clientSecret } : {}),
  };
  try {
    const response = await http.request(spec.url(input.target.config), {
      method: spec.method,
      headers: {
        accept: "application/json",
        "content-type": spec.body === "json" ? "application/json" : "application/x-www-form-urlencoded",
        ...(spec.clientAuth === "basic" ? { authorization: basicAuth(clientId, clientSecret) } : {}),
      },
      body: spec.body === "json" ? JSON.stringify(fields) : new URLSearchParams(fields).toString(),
      accept: REVOKE_ACCEPT,
      maxBytes: 64 * 1024,
    });
    return response.status >= 200 && response.status < 300 ? "revoked" : "failed";
  } catch {
    return "failed";
  }
}

export function confluenceSite(resource: Record<string, unknown>): ConnectionSite | null {
  const id = textOf(resource.id);
  const url = textOf(resource.url);
  const scopes = scopesOf(resource.scopes);
  if (!CLOUD_ID_PATTERN.test(id) || !URL.canParse(url) || new URL(url).protocol !== "https:") return null;
  if (scopes.length && !scopes.some((scope) => scope.includes("confluence"))) return null;
  return { id, name: textOf(resource.name).slice(0, 200) || new URL(url).host, url: new URL(url).origin };
}

export async function accessibleSites(http: SyncHttp, accessToken: string): Promise<ConnectionSite[]> {
  const response = await http.request(ATLASSIAN_RESOURCES_URL, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    maxBytes: 1024 * 1024,
  });
  const sites = listOf(response.json())
    .map(confluenceSite)
    .filter((site): site is ConnectionSite => site !== null);
  return sites.slice(0, MAX_SITES);
}

export function pickSite(sites: ConnectionSite[], preferred: string): ConnectionSite | null {
  if (sites.length === 1) return sites[0]!;
  if (!URL.canParse(preferred)) return null;
  const origin = new URL(preferred).origin;
  return sites.find((site) => site.url === origin) ?? null;
}

export function tokenFresh(secret: SyncSecret, now: number): boolean {
  if (!secret.accessToken) return false;
  if (secret.accessExpiresAt === NEVER_EXPIRES) return true;
  const expires = Number(secret.accessExpiresAt ?? "");
  return Number.isFinite(expires) && expires - TOKEN_SKEW_MS > now;
}

export function withGrant(secret: SyncSecret, grant: TokenGrant): SyncSecret {
  const next: SyncSecret = {
    ...secret,
    accessToken: grant.accessToken,
    accessExpiresAt: grant.expiresAt === null ? NEVER_EXPIRES : String(grant.expiresAt),
  };
  if (grant.refreshToken) {
    next.refreshToken = grant.refreshToken;
    next.refreshExpiresAt = grant.refreshExpiresAt === null ? "" : String(grant.refreshExpiresAt);
  }
  return next;
}
