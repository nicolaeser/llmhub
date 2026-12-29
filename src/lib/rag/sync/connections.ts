import "server-only";

import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { companyOf, inCompany } from "@/lib/auth/scope";
import { open, seal } from "@/lib/crypto";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { redirectAllowed } from "@/lib/mcp/oauth";
import { guardedFetch } from "@/lib/mcp/transport";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { requireKnowledge } from "@/lib/rag/access";
import { connectorFor } from "@/lib/rag/sync/connectors";
import { listOf, recordOf, stringsOf, textOf } from "@/lib/rag/sync/files";
import { SyncError, createSyncHttp, publicSyncCode, sleep, syncCodeOf } from "@/lib/rag/sync/http";
import {
  certificateThumbprint,
  normalizeRsaKey,
  parseServiceAccount,
  storedServiceAccount,
  validateCertificateKey,
  validEmail,
  validThumbprint,
} from "@/lib/rag/sync/jwt";
import {
  REVOKE_TIMEOUT_MS,
  NEVER_EXPIRES,
  accessibleSites,
  authorizeUrl,
  connectionOfState,
  exchangeCode,
  hasGrant,
  knowledgeRedirectUri,
  newSignInState,
  pendingMatches,
  pendingStore,
  pickSite,
  renewGrant,
  revocationPrefersAccess,
  revokeGrant,
  tokenFresh,
  tokenTransportInternal,
  usesAuthorizationCode,
  withGrant,
  withPending,
  withoutGrant,
  withoutPending,
  type RevocationOutcome,
  type TokenGrant,
} from "@/lib/rag/sync/oauth";
import { CLOUD_ID_PATTERN, descriptorFor, requestedScopes, scopesConfigurable } from "@/lib/rag/sync/oauth-providers";
import { s3Endpoint } from "@/lib/rag/sync/providers/s3";
import { davRoot } from "@/lib/rag/sync/providers/webdav";
import { gitApiBase } from "@/lib/rag/sync/providers/git";
import { confluenceApi } from "@/lib/rag/sync/providers/confluence";
import { wikiEndpoint } from "@/lib/rag/sync/providers/wikijs";
import { parseJsonOrNull } from "@/lib/utils/json";
import {
  AUTH_MODES,
  PROVIDER_INFO,
  authModeOf,
  authTypeOfMode,
  connectionCreateSchema,
  connectionIdSchema,
  connectionSiteSchema,
  connectionStoreSchema,
  connectionUpdateSchema,
  modeConfig,
  oauthCallbackSchema,
  oauthStartSchema,
  providerConfigSchemas,
  secretFieldsFor,
} from "@/schemas/knowledge-sync";
import type { ZodType } from "zod";
import type { JsonObject, RowInput } from "@/lib/db/types";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  ConnectionAuthMode,
  ConnectionGrantView,
  ConnectionProvider,
  ConnectionSite,
  ConnectionStatus,
  KnowledgeConnectionRow,
  KnowledgeConnectionView,
} from "@/types/knowledge";
import type {
  ConnectionCheck,
  ConnectionDisconnected,
  ConnectionRuntime,
  ConnectionSaved,
  ConnectionTested,
  ConnectorContext,
  KnowledgeConnectionList,
  OAuthStarted,
  SyncSecret,
  SyncTransport,
} from "@/types/knowledge-sync";

export const MAX_CONNECTIONS = 200;
const TEST_TIMEOUT_MS = 20_000;
const TOKEN_LEASE_MS = 30_000;
const TOKEN_WAIT_MS = 500;
const TOKEN_WAIT_ROUNDS = 40;
const ERROR_CHARS = 200;
const CLEAR_ATTEMPTS = 3;
const THUMBPRINT_INPUT = /^[\da-f]{2}(?:(?:\s+|:)?[\da-f]{2})*$/i;

const SECRET_BOUND_FIELDS: Record<ConnectionProvider, readonly string[]> = {
  s3: ["preset", "endpoint", "region", "accessKeyId"],
  webdav: ["flavor", "baseUrl", "username"],
  git: ["flavor", "baseUrl", "clientId"],
  google_drive: ["mode", "clientId"],
  onedrive: ["mode", "credential", "tenantId", "clientId"],
  confluence: ["flavor", "baseUrl", "email", "clientId"],
  notion: ["clientId"],
  wikijs: ["baseUrl"],
};

const PROVIDER_SCOPE_FIELDS: Record<ConnectionProvider, readonly string[]> = {
  s3: ["preset", "endpoint", "region"],
  webdav: ["flavor", "baseUrl"],
  git: ["flavor", "baseUrl"],
  google_drive: [],
  onedrive: [],
  confluence: ["flavor", "baseUrl"],
  notion: [],
  wikijs: ["baseUrl"],
};

const GRANT_CONFIG_KEYS = ["account", "grant", "cloudId", "siteUrl", "sites"] as const;

export type ConnectionDeps = { transport: (internal: boolean) => SyncTransport; now: () => number };

export const defaultConnectionDeps: ConnectionDeps = { transport: (internal) => guardedFetch(internal), now: Date.now };

function connectionsWithCount() {
  return db.orm.public.KnowledgeConnection.include("sources", (sources) => sources.count());
}

type ConnectionWithCount = KnowledgeConnectionRow & { sources: number };

type ConnectionChanges = Partial<RowInput<"KnowledgeConnection">>;

function jsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

async function updateConnection(where: { id: string; sealedSecret?: string }, data: ConnectionChanges): Promise<number> {
  return db.orm.public.KnowledgeConnection.where(where).updateAndCount(data);
}

function parse<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

export function providerOf(value: string): ConnectionProvider {
  if (!Object.hasOwn(PROVIDER_INFO, value)) throw new Error("SOURCE_KIND_UNAVAILABLE");
  return value as ConnectionProvider;
}

function statusOf(value: string): ConnectionStatus {
  return value === "connected" || value === "error" || value === "needs_auth" ? value : "unverified";
}

export function openSecret(sealed: string): SyncSecret {
  if (!sealed) return {};
  const parsed = recordOf(parseJsonOrNull(open(sealed)));
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function sealSecret(secret: SyncSecret): string {
  const clean = Object.fromEntries(Object.entries(secret).filter(([, value]) => value !== ""));
  return Object.keys(clean).length ? seal(JSON.stringify(clean)) : "";
}

function withoutKeys(config: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([key]) => !keys.includes(key)));
}

function withoutGrantConfig(config: Record<string, unknown>): Record<string, unknown> {
  return withoutKeys(config, GRANT_CONFIG_KEYS);
}

function sitesOf(value: unknown): ConnectionSite[] {
  return listOf(value)
    .map((site) => ({ id: textOf(site.id), name: textOf(site.name), url: textOf(site.url) }))
    .filter((site) => CLOUD_ID_PATTERN.test(site.id));
}

function isoOf(value: string | undefined): string | null {
  const at = Number(value ?? "");
  return value && value !== NEVER_EXPIRES && Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : null;
}

function grantView(
  mode: ConnectionAuthMode,
  config: Record<string, unknown>,
  secret: SyncSecret,
  expiresAt: Date | null,
  names: Map<string, string>,
): ConnectionGrantView | null {
  if (mode !== "oauth") return null;
  const meta = recordOf(config.grant);
  if (!hasGrant(secret) && !Object.keys(meta).length) return null;
  const refreshable = Boolean(secret.refreshToken);
  const by = textOf(meta.by);
  const lasting = secret.accessExpiresAt === NEVER_EXPIRES;
  return {
    scopes: stringsOf(meta.scopes),
    requested: stringsOf(meta.requested),
    by,
    byName: names.get(by) ?? "",
    at: textOf(meta.at) || null,
    refreshable,
    expiresAt: refreshable ? isoOf(secret.refreshExpiresAt) : lasting ? null : (expiresAt?.toISOString() ?? null),
  };
}

export function connectionView(row: ConnectionWithCount, names: Map<string, string> = new Map()): KnowledgeConnectionView {
  const provider = providerOf(row.provider);
  const secret = openSecret(row.sealedSecret);
  const config = recordOf(row.config);
  const mode = authModeOf(provider, row.authType, config);
  const visible = withoutKeys(config, ["grant", "sites"]);
  return {
    id: row.id,
    orgId: row.orgId,
    provider,
    name: row.name,
    authType: row.authType === "oauth" ? "oauth" : "static",
    authMode: mode,
    config: visible,
    hasSecret: secretFieldsFor(provider, mode).some((field) => Boolean(secret[field])),
    grant: grantView(mode, config, secret, row.expiresAt, names),
    sites: mode === "oauth" && !textOf(config.cloudId) ? sitesOf(config.sites) : [],
    status: statusOf(row.status),
    lastError: row.lastError,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    sources: row.sources,
    createdAt: row.createdAt.toISOString(),
  };
}

async function grantNames(rows: KnowledgeConnectionRow[]): Promise<Map<string, string>> {
  const wanted = [...new Set(rows.map((row) => textOf(recordOf(recordOf(row.config).grant).by)).filter(Boolean))];
  if (!wanted.length) return new Map();
  const users = await db.orm.public.User.where((user) => user.id.in(wanted))
    .select("id", "username")
    .all();
  return new Map(users.map((user) => [user.id, user.username]));
}

function internalOf(row: Pick<KnowledgeConnectionRow, "config">): boolean {
  return recordOf(row.config).internal === true;
}

export function serviceUrl(provider: ConnectionProvider, config: Record<string, unknown>, mode: ConnectionAuthMode = "static"): string {
  switch (provider) {
    case "s3":
      return s3Endpoint(config);
    case "webdav":
      return davRoot(config);
    case "git":
      return gitApiBase(config);
    case "confluence":
      if (mode === "oauth") return textOf(config.cloudId) ? confluenceApi(config) : textOf(config.baseUrl);
      return confluenceApi(config);
    case "wikijs":
      return wikiEndpoint(config);
    default:
      return "";
  }
}

function assertServiceUrl(provider: ConnectionProvider, config: Record<string, unknown>, internal: boolean, mode: ConnectionAuthMode): void {
  const url = serviceUrl(provider, config, mode);
  if (!url) return;
  if (/[{}]/.test(url) || !checkServerUrl(url, internal).ok) throw new Error("CONNECTION_URL_BLOCKED");
}

function validConfig(provider: ConnectionProvider, mode: ConnectionAuthMode, raw: Record<string, unknown>): Record<string, unknown> {
  const config = { ...parse(providerConfigSchemas[provider] as ZodType<Record<string, unknown>>, raw), ...modeConfig(provider, mode) };
  if (mode === "oauth" && !textOf(config.clientId)) throw new Error("VALIDATION");
  if (provider === "confluence") {
    if (mode === "oauth" && config.flavor !== "cloud") throw new Error("VALIDATION");
    if (mode === "static" && !textOf(config.baseUrl)) throw new Error("VALIDATION");
  }
  if (provider === "google_drive" && textOf(config.subject) && !validEmail(textOf(config.subject))) throw new Error("VALIDATION");
  if (provider === "onedrive") {
    const thumbprint = textOf(raw.thumbprint).trim();
    if (thumbprint && (!THUMBPRINT_INPUT.test(thumbprint) || !validThumbprint(textOf(config.thumbprint))))
      throw new Error("CONNECTION_KEY_INVALID");
  }
  if (!scopesConfigurable(provider, mode, config)) delete config.scopes;
  if (provider === "google_drive" && mode !== "service_account") delete config.subject;
  if (provider === "onedrive" && mode !== "app_certificate") delete config.thumbprint;
  return config;
}

function modeFor(
  provider: ConnectionProvider,
  requested: ConnectionAuthMode | undefined,
  fallbackAuthType: string,
  raw: Record<string, unknown>,
): ConnectionAuthMode {
  const mode = requested ?? authModeOf(provider, fallbackAuthType, raw);
  if (!AUTH_MODES[provider].includes(mode)) throw new Error("VALIDATION");
  return mode;
}

function secretPatch(
  provider: ConnectionProvider,
  mode: ConnectionAuthMode,
  raw: Record<string, string>,
  config: Record<string, unknown>,
): SyncSecret {
  const patch: SyncSecret = {};
  for (const field of secretFieldsFor(provider, mode)) {
    const value = (raw[field] ?? "").trim();
    if (!value) continue;
    if (field === "privateKey") {
      const key = normalizeRsaKey(value);
      if (!key) throw new Error("CONNECTION_KEY_INVALID");
      if (/(?:BEGIN|END) CERTIFICATE/.test(value)) {
        const thumbprint = certificateThumbprint(value, { privateKey: key, thumbprint: textOf(config.thumbprint) });
        if (!thumbprint) throw new Error("CONNECTION_KEY_INVALID");
        config.thumbprint = thumbprint;
      }
      patch[field] = key;
    } else if (field === "serviceAccountKey") {
      const account = parseServiceAccount(value);
      if (!account) throw new Error("CONNECTION_KEY_INVALID");
      patch[field] = storedServiceAccount(account);
    } else {
      patch[field] = value;
    }
  }
  return patch;
}

function changed(fields: readonly string[], before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return fields.some((field) => JSON.stringify(before[field] ?? "") !== JSON.stringify(after[field] ?? ""));
}

export async function visibleKnowledgeConnection(session: AuthenticatedSession, id: string): Promise<ConnectionWithCount> {
  const row = id ? await connectionsWithCount().where({ id }).first() : null;
  if (!row || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
  return row;
}

async function connectionScope(session: AuthenticatedSession, storeId: string): Promise<{ storeId: string; orgId: string | null }> {
  const store = await db.orm.public.VectorStore.where({ id: storeId }).select("id", "orgId").first();
  if (!store || !inCompany(session, store.orgId)) throw new Error("NOT_FOUND");
  return { storeId: store.id, orgId: store.orgId };
}

export async function connectionForStore(
  session: AuthenticatedSession,
  connectionId: string,
  storeOrgId: string | null,
): Promise<KnowledgeConnectionRow> {
  const row = await visibleKnowledgeConnection(session, connectionId);
  if (row.orgId !== storeOrgId) throw new Error("NOT_FOUND");
  return row;
}

async function viewOf(id: string): Promise<KnowledgeConnectionView> {
  const row = await connectionsWithCount().where({ id }).firstOrThrow();
  return connectionView(row, await grantNames([row]));
}

function auditConfig(row: Pick<KnowledgeConnectionRow, "provider" | "name" | "orgId" | "config" | "status" | "authType">) {
  const config = recordOf(row.config);
  return {
    provider: row.provider,
    name: row.name,
    orgId: row.orgId,
    authMode: authModeOf(providerOf(row.provider), row.authType, config),
    config,
    status: row.status,
  };
}

export async function listKnowledgeConnections(rawStoreId: unknown): Promise<KnowledgeConnectionList> {
  const session = await requireKnowledge("manage");
  const scope = await connectionScope(session, parse(connectionStoreSchema, rawStoreId));
  const rows = await connectionsWithCount()
    .where({ orgId: scope.orgId })
    .orderBy((connection) => connection.createdAt.desc())
    .limit(MAX_CONNECTIONS)
    .all();
  const names = await grantNames(rows);
  return {
    connections: rows.map((row) => connectionView(row, names)),
    redirectUri: knowledgeRedirectUri(),
    oauthReady: redirectAllowed(),
    canInternal: !companyOf(session),
  };
}

export async function createKnowledgeConnection(raw: unknown): Promise<ConnectionSaved> {
  const session = await requireKnowledge("manage");
  const input = parse(connectionCreateSchema, raw);
  const { orgId } = await connectionScope(session, input.storeId);
  const provider = input.provider;
  const mode = modeFor(provider, input.authMode, PROVIDER_INFO[provider].authType, input.config);
  const internal = !companyOf(session) && input.internal;
  const config: Record<string, unknown> = { ...validConfig(provider, mode, input.config), internal };
  assertServiceUrl(provider, config, internal, mode);
  const secret = secretPatch(provider, mode, input.secret, config);
  if (secretFieldsFor(provider, mode).some((field) => !secret[field])) throw new Error("CONNECTION_SECRET_REQUIRED");
  if (mode === "app_certificate") validateCertificateKey(textOf(config.thumbprint), secret.privateKey);
  const { count } = await db.orm.public.KnowledgeConnection.where({ orgId }).aggregate((aggregate) => ({ count: aggregate.count() }));
  if (count >= MAX_CONNECTIONS) throw new Error("CONNECTION_LIMIT_REACHED");
  const row = await db.orm.public.KnowledgeConnection.create({
    orgId,
    provider,
    name: input.name,
    authType: authTypeOfMode(mode),
    config: jsonObject(config),
    sealedSecret: sealSecret(secret),
    status: mode === "oauth" ? "needs_auth" : "unverified",
    createdBy: session.user.id,
  });
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.create",
    objectType: "knowledge_connection",
    objectId: row.id,
    after: { ...auditConfig(row), secretFields: Object.keys(secret) },
  });
  return { connection: await viewOf(row.id) };
}

export async function updateKnowledgeConnection(raw: unknown, deps: ConnectionDeps = defaultConnectionDeps): Promise<ConnectionSaved> {
  const session = await requireKnowledge("manage");
  const input = parse(connectionUpdateSchema, raw);
  const before = await visibleKnowledgeConnection(session, input.id);
  const provider = providerOf(before.provider);
  const stored = recordOf(before.config);
  const previousMode = authModeOf(provider, before.authType, stored);
  const previous = { ...stored, ...modeConfig(provider, previousMode) };
  const mode = modeFor(provider, input.authMode, before.authType, input.config);
  const next = validConfig(provider, mode, input.config);
  const scopeMoved = changed(PROVIDER_SCOPE_FIELDS[provider], previous, next);
  const internal = companyOf(session) ? !scopeMoved && internalOf(before) : input.internal;
  const rebound = mode !== previousMode || changed(SECRET_BOUND_FIELDS[provider], previous, next);
  const kept = rebound
    ? {}
    : Object.fromEntries(GRANT_CONFIG_KEYS.filter((key) => previous[key] !== undefined).map((key) => [key, previous[key]]));
  const config: Record<string, unknown> = { ...next, internal, ...kept };
  assertServiceUrl(provider, config, internal, mode);
  const patch = secretPatch(provider, mode, input.secret, config);
  const storedSecret = openSecret(before.sealedSecret);
  if (rebound && secretFieldsFor(provider, mode).some((field) => !patch[field])) throw new Error("CONNECTION_SECRET_REQUIRED");
  if (mode === "app_certificate" && !config.thumbprint && !rebound && !patch.privateKey) config.thumbprint = previous.thumbprint;
  const certificateChanged = mode === "app_certificate" && (Boolean(patch.privateKey) || config.thumbprint !== previous.thumbprint);
  const secret: SyncSecret = { ...(rebound ? {} : storedSecret), ...patch };
  if (mode === "app_certificate") validateCertificateKey(textOf(config.thumbprint), secret.privateKey);
  const credentialsChanged = rebound || certificateChanged || Object.keys(patch).length > 0;
  const status = rebound && mode === "oauth" ? "needs_auth" : credentialsChanged ? "unverified" : before.status;
  const updated = await updateConnection(
    { id: before.id, sealedSecret: before.sealedSecret },
    {
      name: input.name,
      authType: authTypeOfMode(mode),
      config: jsonObject(config),
      sealedSecret: sealSecret(certificateChanged ? withoutGrant(secret) : secret),
      status,
      ...(status !== before.status ? { lastError: "", checkedAt: null } : {}),
      ...(rebound || certificateChanged ? { expiresAt: null } : {}),
    },
  );
  if (updated !== 1) throw new Error("CONFLICT");
  const revocation = rebound ? await revokeConnectionGrant(runtimeOf(before), deps) : "none";
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.update",
    objectType: "knowledge_connection",
    objectId: before.id,
    before: auditConfig(before),
    after: {
      provider: before.provider,
      name: input.name,
      orgId: before.orgId,
      authMode: mode,
      config,
      status,
      secretFields: Object.keys(patch),
      ...(revocation !== "none" ? { revocation } : {}),
    },
  });
  return { connection: await viewOf(before.id) };
}

async function revokeConnectionGrant(runtime: ConnectionRuntime, deps: ConnectionDeps): Promise<RevocationOutcome> {
  if (!usesAuthorizationCode(runtime)) return "unsupported";
  if (!hasGrant(runtime.secret)) return "none";
  const internal = tokenTransportInternal(runtime, runtime.internal);
  const started = deps.now();
  const http = createSyncHttp({
    transport: deps.transport(internal),
    internal,
    signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    budget: { requests: 4, bytes: 1024 * 1024, deadline: started + REVOKE_TIMEOUT_MS },
    now: deps.now,
  });
  let secret = runtime.secret;
  if (revocationPrefersAccess(runtime) && !tokenFresh(secret, started) && secret.refreshToken) {
    try {
      secret = withGrant(secret, await renewGrant(http, { target: runtime, secret, now: started }));
    } catch (err) {
      logger.warn("rag.connection_revoke_refresh_failed", { connectionId: runtime.id, provider: runtime.provider, ...errorFields(err) });
    }
  }
  const outcome = await revokeGrant(http, { target: runtime, secret });
  if (outcome === "failed") logger.warn("rag.connection_revoke_failed", { connectionId: runtime.id, provider: runtime.provider });
  return outcome;
}

export async function deleteKnowledgeConnection(rawId: unknown, deps: ConnectionDeps = defaultConnectionDeps): Promise<{ id: string }> {
  const session = await requireKnowledge("manage");
  const row = await visibleKnowledgeConnection(session, parse(connectionIdSchema, rawId));
  const { count: used } = await db.orm.public.KnowledgeSource.where({ connectionId: row.id }).aggregate((aggregate) => ({
    count: aggregate.count(),
  }));
  if (used > 0) throw new Error("CONNECTION_IN_USE");
  const revocation = await revokeConnectionGrant(runtimeOf(row), deps);
  await db.orm.public.KnowledgeConnection.where({ id: row.id }).deleteAndCount();
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.delete",
    objectType: "knowledge_connection",
    objectId: row.id,
    before: auditConfig(row),
    ...(revocation !== "none" && revocation !== "unsupported" ? { after: { revocation } } : {}),
  });
  return { id: row.id };
}

export async function disconnectKnowledgeConnection(
  rawId: unknown,
  deps: ConnectionDeps = defaultConnectionDeps,
): Promise<ConnectionDisconnected> {
  const session = await requireKnowledge("manage");
  const row = await visibleKnowledgeConnection(session, parse(connectionIdSchema, rawId));
  const runtime = runtimeOf(row);
  if (!usesAuthorizationCode(runtime)) throw new Error("VALIDATION");
  const revocation = await revokeConnectionGrant(runtime, deps);
  let cleared = false;
  for (let attempt = 0; attempt < CLEAR_ATTEMPTS && !cleared; attempt++) {
    const current = await db.orm.public.KnowledgeConnection.where({ id: row.id }).first();
    if (!current) throw new Error("NOT_FOUND");
    const saved = await updateConnection(
      { id: row.id, sealedSecret: current.sealedSecret },
      {
        sealedSecret: sealSecret(withoutGrant(openSecret(current.sealedSecret))),
        config: jsonObject(withoutGrantConfig(recordOf(current.config))),
        status: "needs_auth",
        lastError: "",
        checkedAt: new Date(deps.now()),
        expiresAt: null,
      },
    );
    cleared = saved === 1;
  }
  if (!cleared) throw new Error("CONFLICT");
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.oauth_disconnect",
    objectType: "knowledge_connection",
    objectId: row.id,
    before: { provider: row.provider, orgId: row.orgId, grantedBy: textOf(recordOf(recordOf(row.config).grant).by) },
    after: { status: "needs_auth", revocation },
  });
  return { connection: await viewOf(row.id), revocation };
}

export function runtimeOf(row: KnowledgeConnectionRow): ConnectionRuntime {
  const provider = providerOf(row.provider);
  return {
    id: row.id,
    orgId: row.orgId,
    provider,
    authType: row.authType === "oauth" ? "oauth" : "static",
    config: recordOf(row.config),
    secret: openSecret(row.sealedSecret),
    internal: internalOf(row),
  };
}

export async function markConnection(id: string, status: ConnectionStatus, lastError: string): Promise<void> {
  await updateConnection({ id }, { status, lastError: lastError.slice(0, ERROR_CHARS), checkedAt: new Date() });
}

export function failureOf(
  runtime: Pick<ConnectionRuntime, "provider" | "authType" | "config">,
  err: unknown,
): { status: ConnectionStatus; code: string } | null {
  const code = syncCodeOf(err);
  if (!code) return null;
  const signedIn = usesAuthorizationCode(runtime);
  if (code === "CONNECTION_NEEDS_AUTH") return signedIn ? { status: "needs_auth", code } : { status: "error", code: "CONNECTION_REJECTED" };
  if (code === "CONNECTION_REJECTED" && signedIn && err instanceof SyncError && err.status === 401)
    return { status: "needs_auth", code: "CONNECTION_NEEDS_AUTH" };
  if (code === "CONNECTION_REJECTED" || code === "CONNECTION_URL_BLOCKED") return { status: "error", code };
  return null;
}

export async function markFailure(row: KnowledgeConnectionRow, err: unknown): Promise<void> {
  const failure = failureOf(runtimeOf(row), err);
  if (failure) await markConnection(row.id, failure.status, failure.code);
}

const inflight = new Map<string, Promise<string>>();

async function obtainToken(id: string, deps: ConnectionDeps, signal: AbortSignal): Promise<string> {
  const key = `knowledge_connection_token:${id}`;
  for (let round = 0; round < TOKEN_WAIT_ROUNDS; round++) {
    const row = await db.orm.public.KnowledgeConnection.where({ id }).first();
    if (!row) throw new Error("NOT_FOUND");
    const runtime = runtimeOf(row);
    if (tokenFresh(runtime.secret, deps.now())) return runtime.secret.accessToken!;
    const lease = await acquireLease(key, TOKEN_LEASE_MS, deps.now());
    if (!lease) {
      await sleep(TOKEN_WAIT_MS, signal);
      continue;
    }
    try {
      const current = await db.orm.public.KnowledgeConnection.where({ id }).first();
      if (!current) throw new Error("NOT_FOUND");
      const latest = runtimeOf(current);
      if (tokenFresh(latest.secret, deps.now())) return latest.secret.accessToken!;
      const internal = tokenTransportInternal(latest, latest.internal);
      const http = createSyncHttp({ transport: deps.transport(internal), internal, signal });
      let grant: TokenGrant;
      try {
        grant = await renewGrant(http, { target: latest, secret: latest.secret, now: deps.now() });
      } catch (err) {
        const failure = failureOf(latest, err);
        if (failure && syncCodeOf(err) === "CONNECTION_NEEDS_AUTH") {
          await updateConnection(
            { id, sealedSecret: current.sealedSecret },
            { status: failure.status, lastError: failure.code, checkedAt: new Date(deps.now()) },
          );
          throw new SyncError(
            failure.code === "CONNECTION_NEEDS_AUTH" ? "CONNECTION_NEEDS_AUTH" : "CONNECTION_REJECTED",
            err instanceof SyncError ? err.status : 0,
          );
        }
        throw err;
      }
      await updateConnection(
        { id, sealedSecret: current.sealedSecret },
        {
          sealedSecret: sealSecret(withGrant(latest.secret, grant)),
          expiresAt: grant.expiresAt === null ? null : new Date(grant.expiresAt),
          ...(current.status === "needs_auth" ? {} : { status: "connected", lastError: "" }),
        },
      );
      return grant.accessToken;
    } finally {
      await releaseLease(key, lease);
    }
  }
  throw new SyncError("CONNECTION_UNREACHABLE");
}

export function connectionAccessToken(
  id: string,
  deps: ConnectionDeps = defaultConnectionDeps,
  signal: AbortSignal = AbortSignal.timeout(60_000),
): Promise<string> {
  const running = inflight.get(id);
  if (running) return running;
  const pending = obtainToken(id, deps, signal).finally(() => inflight.delete(id));
  inflight.set(id, pending);
  return pending;
}

export function connectorContext(input: {
  runtime: ConnectionRuntime;
  signal: AbortSignal;
  fileBytes: number;
  deps?: ConnectionDeps;
  budget?: { requests: number; bytes: number; deadline: number };
}): ConnectorContext {
  const deps = input.deps ?? defaultConnectionDeps;
  const connector = connectorFor(input.runtime.provider);
  const http = createSyncHttp({
    transport: deps.transport(input.runtime.internal),
    internal: input.runtime.internal,
    signal: input.signal,
    budget: input.budget,
    minIntervalMs: connector.minIntervalMs,
    now: deps.now,
  });
  return {
    connection: input.runtime,
    http,
    signal: input.signal,
    fileBytes: input.fileBytes,
    accessToken: () => (input.runtime.authType === "oauth" ? connectionAccessToken(input.runtime.id, deps, input.signal) : Promise.resolve("")),
  };
}

type CheckResult = { status: ConnectionStatus; lastError: string; check: ConnectionCheck | null };

export async function checkConnection(row: KnowledgeConnectionRow, deps: ConnectionDeps = defaultConnectionDeps): Promise<CheckResult> {
  const runtime = runtimeOf(row);
  if (usesAuthorizationCode(runtime) && !hasGrant(runtime.secret)) {
    return { status: "needs_auth", lastError: "CONNECTION_NEEDS_AUTH", check: null };
  }
  if (runtime.provider === "confluence" && usesAuthorizationCode(runtime) && !textOf(runtime.config.cloudId)) {
    return {
      status: "unverified",
      lastError: sitesOf(runtime.config.sites).length ? "CONNECTION_SITE_REQUIRED" : "CONNECTION_SITE_MISSING",
      check: null,
    };
  }
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  try {
    const ctx = connectorContext({
      runtime,
      signal,
      fileBytes: 0,
      deps,
      budget: { requests: 20, bytes: 16 * 1024 * 1024, deadline: deps.now() + TEST_TIMEOUT_MS },
    });
    const check = await connectorFor(runtime.provider).test(ctx);
    return { status: "connected", lastError: "", check };
  } catch (err) {
    const syncCode = syncCodeOf(err);
    if (!syncCode) logger.warn("rag.connection_test_failed", { connectionId: row.id, provider: row.provider, ...errorFields(err) });
    const failure = failureOf(runtime, err);
    if (failure) return { status: failure.status, lastError: failure.code, check: null };
    const code = syncCode ? publicSyncCode(syncCode) : "CONNECTION_UNREACHABLE";
    return { status: "error", lastError: code, check: null };
  }
}

async function storeCheck(row: KnowledgeConnectionRow, result: CheckResult, now: number): Promise<void> {
  const account = result.check?.account.slice(0, ERROR_CHARS) ?? "";
  const latest = account ? await db.orm.public.KnowledgeConnection.where({ id: row.id }).select("config").first() : null;
  await updateConnection(
    { id: row.id },
    {
      status: result.status,
      lastError: result.lastError.slice(0, ERROR_CHARS),
      checkedAt: new Date(now),
      ...(account && latest ? { config: jsonObject({ ...recordOf(latest.config), account }) } : {}),
    },
  );
}

export async function testKnowledgeConnection(rawId: unknown): Promise<ConnectionTested> {
  const session = await requireKnowledge("manage");
  const row = await visibleKnowledgeConnection(session, parse(connectionIdSchema, rawId));
  const result = await checkConnection(row);
  await storeCheck(row, result, Date.now());
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.test",
    objectType: "knowledge_connection",
    objectId: row.id,
    after: { status: result.status, lastError: result.lastError },
  });
  return { connection: await viewOf(row.id), check: result.check };
}

export async function startKnowledgeOAuth(raw: unknown): Promise<OAuthStarted> {
  const session = await requireKnowledge("manage");
  const input = parse(oauthStartSchema, raw);
  const row = await visibleKnowledgeConnection(session, input.id);
  const scope = await connectionScope(session, input.storeId);
  if (row.orgId !== scope.orgId) throw new Error("NOT_FOUND");
  const runtime = runtimeOf(row);
  if (!usesAuthorizationCode(runtime)) throw new Error("VALIDATION");
  if (!redirectAllowed()) throw new Error("OAUTH_APP_URL");
  if (!runtime.secret.clientSecret || !textOf(runtime.config.clientId)) throw new Error("CONNECTION_SECRET_REQUIRED");
  const { state, verifier } = newSignInState(row.id);
  const secret = withPending(runtime.secret, {
    state,
    verifier,
    userId: session.user.id,
    sessionId: session.sessionId,
    orgId: row.orgId,
    storeId: scope.storeId,
    issuedAt: Date.now(),
  });
  const saved = await updateConnection({ id: row.id, sealedSecret: row.sealedSecret }, { sealedSecret: sealSecret(secret) });
  if (saved !== 1) throw new Error("CONFLICT");
  return { url: authorizeUrl({ target: runtime, state, verifier, redirectUri: knowledgeRedirectUri() }) };
}

async function siteConfig(
  runtime: ConnectionRuntime,
  grant: TokenGrant,
  deps: ConnectionDeps,
): Promise<{ config: Record<string, unknown>; resolved: boolean; lastError: string }> {
  const base = withoutGrantConfig(runtime.config);
  if (descriptorFor(runtime.provider, runtime.config)?.resources !== "atlassian_sites") return { config: base, resolved: true, lastError: "" };
  const http = createSyncHttp({ transport: deps.transport(false), internal: false, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  const sites = await accessibleSites(http, grant.accessToken);
  const picked = pickSite(sites, textOf(runtime.config.baseUrl));
  if (picked) return { config: { ...base, cloudId: picked.id, siteUrl: picked.url, account: picked.name }, resolved: true, lastError: "" };
  return { config: { ...base, sites }, resolved: false, lastError: sites.length ? "CONNECTION_SITE_REQUIRED" : "CONNECTION_SITE_MISSING" };
}

export async function knowledgeOAuthReturn(rawState: unknown): Promise<string | null> {
  const state = typeof rawState === "string" ? rawState : "";
  const id = connectionOfState(state);
  const row = id ? await db.orm.public.KnowledgeConnection.where({ id }).select("sealedSecret").first() : null;
  return row ? pendingStore(openSecret(row.sealedSecret), state) : null;
}

export async function completeKnowledgeOAuth(raw: unknown, deps: ConnectionDeps = defaultConnectionDeps): Promise<{ connectionId: string }> {
  const session = await requireKnowledge("manage");
  const input = parse(oauthCallbackSchema, raw);
  const id = connectionOfState(input.state);
  const row = id ? await db.orm.public.KnowledgeConnection.where({ id }).first() : null;
  if (!row || !inCompany(session, row.orgId)) throw new Error("OAUTH_STATE_INVALID");
  const runtime = runtimeOf(row);
  const matches = pendingMatches(runtime.secret, {
    state: input.state,
    userId: session.user.id,
    sessionId: session.sessionId,
    orgId: row.orgId,
    now: deps.now(),
  });
  if (!matches || !usesAuthorizationCode(runtime)) throw new Error("OAUTH_STATE_INVALID");
  const verifier = runtime.secret.oauthVerifier ?? "";
  const cleared = withoutPending(runtime.secret);
  const clearedSealed = sealSecret(cleared);
  const consumed = await updateConnection({ id: row.id, sealedSecret: row.sealedSecret }, { sealedSecret: clearedSealed });
  if (consumed !== 1) throw new Error("OAUTH_STATE_INVALID");
  if (input.error) throw new Error(input.error === "access_denied" ? "OAUTH_DENIED" : "CONNECTION_REJECTED");
  if (!input.code) throw new Error("OAUTH_STATE_INVALID");
  const internal = tokenTransportInternal(runtime, runtime.internal);
  const http = createSyncHttp({ transport: deps.transport(internal), internal, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  let grant: TokenGrant;
  let site: Awaited<ReturnType<typeof siteConfig>>;
  try {
    grant = await exchangeCode(http, {
      target: runtime,
      secret: cleared,
      code: input.code,
      verifier,
      redirectUri: knowledgeRedirectUri(),
      now: deps.now(),
    });
    if (descriptorFor(runtime.provider, runtime.config)?.refreshRequired && !grant.refreshToken) throw new SyncError("CONNECTION_NEEDS_AUTH");
    site = await siteConfig(runtime, grant, deps);
  } catch (err) {
    const code = syncCodeOf(err) ?? "CONNECTION_UNREACHABLE";
    await markConnection(row.id, code === "CONNECTION_NEEDS_AUTH" ? "needs_auth" : "error", code);
    throw new Error(code === "CONNECTION_NEEDS_AUTH" ? "CONNECTION_REJECTED" : code, { cause: err });
  }
  const requested = requestedScopes(runtime.provider, "oauth", runtime.config);
  const config = {
    ...site.config,
    ...(grant.account && !site.config.account ? { account: grant.account } : {}),
    grant: { scopes: grant.scopes, requested, by: session.user.id, at: new Date(deps.now()).toISOString() },
  };
  const stored = await updateConnection(
    { id: row.id, sealedSecret: clearedSealed },
    {
      sealedSecret: sealSecret(withGrant(cleared, grant)),
      config: jsonObject(config),
      expiresAt: grant.expiresAt === null ? null : new Date(grant.expiresAt),
      status: site.resolved ? "connected" : "unverified",
      lastError: site.lastError,
      checkedAt: new Date(deps.now()),
    },
  );
  if (stored !== 1) throw new Error("CONFLICT");
  if (site.resolved) {
    const fresh = await db.orm.public.KnowledgeConnection.where({ id: row.id }).firstOrThrow();
    await storeCheck(fresh, await checkConnection(fresh, deps), deps.now());
  }
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.oauth_connect",
    objectType: "knowledge_connection",
    objectId: row.id,
    after: { provider: row.provider, orgId: row.orgId, scopes: grant.scopes, requested, site: textOf(site.config.cloudId) || null },
  });
  return { connectionId: row.id };
}

export async function selectKnowledgeConnectionSite(raw: unknown, deps: ConnectionDeps = defaultConnectionDeps): Promise<ConnectionSaved> {
  const session = await requireKnowledge("manage");
  const input = parse(connectionSiteSchema, raw);
  const row = await visibleKnowledgeConnection(session, input.id);
  const runtime = runtimeOf(row);
  if (descriptorFor(runtime.provider, runtime.config)?.resources !== "atlassian_sites" || !usesAuthorizationCode(runtime))
    throw new Error("VALIDATION");
  const site = sitesOf(runtime.config.sites).find((candidate) => candidate.id === input.siteId);
  if (!site) throw new Error("NOT_FOUND");
  const config = { ...withoutKeys(runtime.config, ["sites"]), cloudId: site.id, siteUrl: site.url, account: site.name };
  const saved = await updateConnection({ id: row.id }, { config: jsonObject(config), status: "unverified", lastError: "" });
  if (saved !== 1) throw new Error("CONFLICT");
  const fresh = await db.orm.public.KnowledgeConnection.where({ id: row.id }).firstOrThrow();
  await storeCheck(fresh, await checkConnection(fresh, deps), deps.now());
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.site_select",
    objectType: "knowledge_connection",
    objectId: row.id,
    after: { provider: row.provider, orgId: row.orgId, site: site.id, siteUrl: site.url },
  });
  return { connection: await viewOf(row.id) };
}

export async function syncRuntime(connectionId: string | null, storeOrgId: string | null): Promise<KnowledgeConnectionRow> {
  const row = connectionId ? await db.orm.public.KnowledgeConnection.where({ id: connectionId }).first() : null;
  if (!row || row.orgId !== storeOrgId) throw new Error("CONNECTION_NOT_FOUND");
  if (row.status === "needs_auth") throw new Error("CONNECTION_NEEDS_AUTH");
  if (row.provider === "confluence" && row.authType === "oauth" && !textOf(recordOf(row.config).cloudId))
    throw new Error("CONNECTION_SITE_REQUIRED");
  return row;
}
