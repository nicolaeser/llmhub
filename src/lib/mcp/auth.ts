import "server-only";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { open, seal } from "@/lib/crypto";
import { staticAuth } from "@/lib/mcp/client";
import { McpError } from "@/lib/mcp/errors";
import {
  MCP_OAUTH_FATAL_ERRORS,
  discoverOAuth,
  manualClient,
  mergeScopes,
  openClient,
  sealClient,
  tokenRequest,
} from "@/lib/mcp/oauth";
import {
  claimLogin,
  loginLabel,
  loginTargetKey,
  markNeedsScope,
  readLogin,
  releaseLogin,
  saveRefreshedLogin,
  storeLogin,
  type LoginTarget,
  type StoredLogin,
} from "@/lib/mcp/oauth-login-store";
import { errorFields } from "@/lib/logging/format";
import { authHeaderNames } from "@/schemas/mcp";
import { logger } from "@/lib/logging/logger";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { JsonMap } from "@/types/gateway";
import type {
  HostedSpec,
  McpAuth,
  McpFetch,
  McpHostedAuth,
  McpOAuthClient,
  McpOAuthLoginState,
  McpServerRecord,
  McpTokenGrant,
} from "@/types/mcp";

const REFRESH_SKEW_MS = 60_000;
const LEASE_MS = 30_000;
const LEASE_WAIT_MS = 10_000;
const LEASE_POLL_MS = 250;
const CLIENT_CREDENTIALS_EXTENSION = "io.modelcontextprotocol/oauth-client-credentials";
const UNSAFE_PROP_NAMES = new Set(["__proto__", "constructor", "prototype"]);

const refreshing = new Map<string, Promise<string>>();

function singleEntry(name: string, value: string): Record<string, string> {
  if (!name || UNSAFE_PROP_NAMES.has(name)) return {};
  return Object.fromEntries([[name, value]]);
}

export function headerEntries(rawNames: string, secret: string): Record<string, string> {
  const names = authHeaderNames(rawNames);
  if (names.length <= 1) return singleEntry(names[0] ?? "", secret);
  const values = secret.trim().split(/\s+/);
  if (values.length !== names.length) return {};
  return Object.fromEntries(names.flatMap((name, index) => (UNSAFE_PROP_NAMES.has(name) ? [] : [[name, values[index]!]])));
}

type OAuthRecord = Pick<
  McpServerRecord,
  "id" | "url" | "internal" | "authSecret" | "oauthGrant" | "oauthClientId" | "oauthScopes" | "installationId" | "credentialId"
>;

export function loginTarget(record: Pick<McpServerRecord, "id" | "installationId" | "credentialId">): LoginTarget {
  if (record.credentialId) return { serverId: record.id, credentialId: record.credentialId };
  if (record.installationId) return { serverId: record.id, installationId: record.installationId };
  return { serverId: record.id };
}

export function authHeaders(server: Pick<McpServerRecord, "authType" | "authHeader" | "authSecret">): Record<string, string> {
  const secret = server.authSecret ? open(server.authSecret) : "";
  if (!secret) return {};
  if (server.authType === "bearer") return { Authorization: `Bearer ${secret}` };
  if (server.authType === "basic" && server.authHeader) {
    return { Authorization: `Basic ${Buffer.from(`${server.authHeader}:${secret}`, "utf8").toString("base64")}` };
  }
  if (server.authType === "header" && server.authHeader) return headerEntries(server.authHeader, secret);
  return {};
}

type HostedAuthSource = Pick<McpServerRecord, "authType" | "authHeader" | "authSecret"> &
  Partial<Pick<McpServerRecord, "id" | "url" | "installationId" | "credentialId">> & { spec?: Pick<HostedSpec, "session"> };

function sessionKey(server: HostedAuthSource, username: string, password: string): string {
  const parts = [server.id ?? "", server.credentialId ?? server.installationId ?? "server", server.url ?? "", username, password];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

export function hostedAuth(server: HostedAuthSource): McpHostedAuth {
  if (server.authType === "basic" && server.spec?.session) {
    const secret = server.authSecret ? open(server.authSecret) : "";
    if (!secret || !server.authHeader) return { headers: {}, query: {} };
    return { headers: {}, query: {}, login: { username: server.authHeader, password: secret, key: sessionKey(server, server.authHeader, secret) } };
  }
  if (server.authType === "query") {
    const secret = server.authSecret ? open(server.authSecret) : "";
    return { headers: {}, query: secret && server.authHeader ? singleEntry(server.authHeader, secret) : {} };
  }
  return { headers: authHeaders(server), query: {} };
}

export function withQueryAuth(
  fetch: McpFetch,
  server: Pick<McpServerRecord, "url" | "authType" | "authHeader" | "authSecret">,
): McpFetch {
  const entries = Object.entries(hostedAuth(server).query);
  const origin = URL.canParse(server.url) ? new URL(server.url).origin : "";
  if (!entries.length || !origin) return fetch;
  return (url, init) => {
    const target = new URL(url);
    if (target.origin === origin) for (const [name, value] of entries) target.searchParams.set(name, value);
    return fetch(target.toString(), init);
  };
}

export function sealTokens(grant: Pick<McpTokenGrant, "access" | "refresh">): string {
  return seal(JSON.stringify({ access: grant.access, refresh: grant.refresh }));
}

export function loginOf(row: StoredLogin, target: LoginTarget): McpOAuthLoginState | null {
  const client = openClient(row.client);
  const tokens = parseJsonOrNull(open(row.tokens)) as JsonMap | null;
  if (!client || !tokens) {
    logger.warn("mcp.oauth_login_unreadable", loginLabel(target));
    return null;
  }
  return {
    issuer: row.issuer,
    tokenEndpoint: row.tokenEndpoint,
    revocationEndpoint: row.revocationEndpoint,
    resource: row.resource,
    client,
    tokens: {
      access: typeof tokens.access === "string" ? tokens.access : "",
      refresh: typeof tokens.refresh === "string" ? tokens.refresh : "",
    },
    scope: row.scope,
    expiresAt: row.expiresAt?.getTime() ?? null,
    version: row.version,
  };
}

function usable(state: McpOAuthLoginState, stale: string, now = Date.now()): boolean {
  if (!state.tokens.access || state.tokens.access === stale) return false;
  return state.expiresAt === null || state.expiresAt - now > REFRESH_SKEW_MS;
}

function stillValid(state: McpOAuthLoginState, stale: string, now = Date.now()): boolean {
  return Boolean(state.tokens.access) && state.tokens.access !== stale && (state.expiresAt === null || state.expiresAt > now);
}

function fatal(err: unknown): boolean {
  return err instanceof McpError && err.code === "MCP_OAUTH_TOKEN" && MCP_OAUTH_FATAL_ERRORS.has(err.detail);
}

export function loginData(input: {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  resource: string;
  client: McpOAuthClient;
  grant: McpTokenGrant;
  scope: string;
}) {
  return {
    issuer: input.issuer,
    tokenEndpoint: input.tokenEndpoint,
    revocationEndpoint: input.revocationEndpoint ?? "",
    resource: input.resource,
    client: sealClient(input.client),
    tokens: sealTokens(input.grant),
    scope: input.grant.scope || input.scope,
    expiresAt: input.grant.expiresAt,
    status: "active",
    leaseUntil: null,
    needsScope: "",
  };
}

async function requestClientCredentials(record: OAuthRecord, fetch: McpFetch, current: McpOAuthLoginState | null) {
  const discovered = current
    ? null
    : await discoverOAuth({ url: record.url, scopes: record.oauthScopes, previousScope: "", offline: false }, fetch);
  const issuer = current?.issuer ?? discovered!.server.issuer;
  const tokenEndpoint = current?.tokenEndpoint ?? discovered!.server.tokenEndpoint;
  const revocationEndpoint = current?.revocationEndpoint ?? discovered!.server.revocationEndpoint;
  const resource = current?.resource ?? discovered!.resource;
  const scope = record.oauthScopes || current?.scope || discovered?.scope || "";
  const client = manualClient(
    { clientId: record.oauthClientId, sealedSecret: record.authSecret, redirectUri: "" },
    { tokenAuthMethods: discovered?.server.tokenAuthMethods ?? [] },
  );
  if (current && current.client.clientId === client.clientId) client.authMethod = current.client.authMethod;
  if (!client.clientId || !client.clientSecret) throw new McpError("MCP_OAUTH_CLIENT_REQUIRED");
  const grant = await tokenRequest(fetch, tokenEndpoint, client, {
    grant_type: "client_credentials",
    resource,
    scope,
  });
  return { issuer, tokenEndpoint, revocationEndpoint, resource, client, grant, scope };
}

async function issueClientCredentials(record: OAuthRecord, fetch: McpFetch, current: McpOAuthLoginState | null): Promise<string> {
  const issued = await requestClientCredentials(record, fetch, current);
  await storeLogin(loginTarget(record), loginData(issued));
  return issued.grant.access;
}

export function trialClientCredentials(record: OAuthRecord, fetch: McpFetch): McpAuth {
  let token: Promise<string> | null = null;
  return {
    async headers() {
      token ??= requestClientCredentials(record, fetch, null).then((issued) => issued.grant.access);
      return { Authorization: `Bearer ${await token}` };
    },
    async rejected() {
      return false;
    },
  };
}

async function renew(record: OAuthRecord, row: StoredLogin, state: McpOAuthLoginState, fetch: McpFetch, stale: string): Promise<string> {
  const target = loginTarget(record);
  try {
    if (!state.tokens.refresh) {
      if (!usesClientCredentials(record)) throw new McpError("MCP_OAUTH_TOKEN", "invalid_grant");
      return await issueClientCredentials(record, fetch, state);
    }
    const grant = await tokenRequest(fetch, state.tokenEndpoint, state.client, {
      grant_type: "refresh_token",
      refresh_token: state.tokens.refresh,
      resource: state.resource,
    });
    const saved = await saveRefreshedLogin(target, {
      tokens: sealTokens({ access: grant.access, refresh: grant.refresh || state.tokens.refresh }),
      scope: grant.scope || state.scope,
      expiresAt: grant.expiresAt,
      leaseUntil: null,
    });
    if (!saved) throw new Error("NOT_FOUND");
    return grant.access;
  } catch (err) {
    const expired = fatal(err);
    await releaseLogin(target, row.version, expired);
    logger.warn("mcp.oauth_refresh_failed", {
      ...loginLabel(target),
      fatal: expired,
      ...(err instanceof McpError ? { code: err.code, detail: err.detail } : errorFields(err)),
    });
    if (!expired && stillValid(state, stale)) return state.tokens.access;
    throw expired ? new McpError("MCP_AUTH_REQUIRED") : err;
  }
}

function usesClientCredentials(record: OAuthRecord): boolean {
  return record.oauthGrant === "client_credentials" && !record.installationId && !record.credentialId;
}

async function refreshLogin(record: OAuthRecord, fetch: McpFetch, stale: string): Promise<string> {
  const deadline = Date.now() + LEASE_WAIT_MS;
  const target = loginTarget(record);
  for (;;) {
    const row = await readLogin(target);
    const state = row && row.status === "active" ? loginOf(row, target) : null;
    if (!row || !state) {
      if (usesClientCredentials(record)) return issueClientCredentials(record, fetch, null);
      throw new McpError("MCP_AUTH_REQUIRED");
    }
    if (usable(state, stale)) return state.tokens.access;
    const now = new Date();
    const claimed = await claimLogin(target, row.version, now, new Date(now.getTime() + LEASE_MS));
    if (claimed) return renew(record, row, state, fetch, stale);
    if (Date.now() > deadline) {
      if (stillValid(state, stale)) return state.tokens.access;
      throw new McpError("MCP_TIMEOUT", "token refresh");
    }
    await delay(LEASE_POLL_MS);
  }
}

export async function oauthAccessToken(record: OAuthRecord, fetch: McpFetch, stale = ""): Promise<string> {
  const target = loginTarget(record);
  const row = await readLogin(target);
  const state = row && row.status === "active" ? loginOf(row, target) : null;
  if (state && usable(state, stale)) return state.tokens.access;

  if (!state && !usesClientCredentials(record)) throw new McpError("MCP_AUTH_REQUIRED");
  const key = `${loginTargetKey(target)}:${stale}`;
  const pending = refreshing.get(key);
  if (pending) return pending;
  const started = refreshLogin(record, fetch, stale).finally(() => refreshing.delete(key));
  refreshing.set(key, started);
  return started;
}

export function mcpAuthFor(record: OAuthRecord & Pick<McpServerRecord, "authType" | "authHeader">, fetch: McpFetch): McpAuth {
  if (record.authType === "oauth") {
    let used = "";
    return {
      async headers() {
        used = await oauthAccessToken(record, fetch);
        return { Authorization: `Bearer ${used}` };
      },
      async rejected() {
        if (!used) return false;
        const stale = used;
        return (await oauthAccessToken(record, fetch, stale)) !== stale;
      },
      async insufficientScope(scope) {
        await recordNeededScope(loginTarget(record), scope);
      },
    };
  }
  return staticAuth(authHeaders(record));
}

export function mcpCapabilities(record: Pick<McpServerRecord, "authType" | "oauthGrant">): JsonMap | undefined {
  if (record.authType !== "oauth" || record.oauthGrant !== "client_credentials") return undefined;
  return { extensions: { [CLIENT_CREDENTIALS_EXTENSION]: {} } };
}

export async function recordNeededScope(target: LoginTarget, scope: string): Promise<void> {
  const row = await readLogin(target);
  if (!row || !scope.trim()) return;
  const needed = mergeScopes(row.scope, row.needsScope, scope);
  if (needed === mergeScopes(row.scope) || needed === row.needsScope) return;
  await markNeedsScope(target, needed);
  logger.info("mcp.oauth_scope_needed", { ...loginLabel(target), scope: needed });
}
