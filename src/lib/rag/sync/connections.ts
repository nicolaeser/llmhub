import "server-only";

import prisma from "@/lib/db/prisma";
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
import { recordOf } from "@/lib/rag/sync/files";
import { SyncError, createSyncHttp, publicSyncCode, sleep, syncCodeOf } from "@/lib/rag/sync/http";
import {
  authorizeUrl,
  connectionOfState,
  exchangeCode,
  knowledgeRedirectUri,
  newSignInState,
  oauthProvider,
  pendingMatches,
  pendingStore,
  renewGrant,
  tokenFresh,
  usesAuthorizationCode,
  withGrant,
  withPending,
  withoutPending,
} from "@/lib/rag/sync/oauth";
import { s3Endpoint } from "@/lib/rag/sync/providers/s3";
import { davRoot } from "@/lib/rag/sync/providers/webdav";
import { gitApiBase } from "@/lib/rag/sync/providers/git";
import { confluenceApi } from "@/lib/rag/sync/providers/confluence";
import { wikiEndpoint } from "@/lib/rag/sync/providers/wikijs";
import { parseJsonOrNull } from "@/lib/utils/json";
import {
  PROVIDER_INFO,
  SECRET_FIELDS,
  connectionCreateSchema,
  connectionIdSchema,
  connectionStoreSchema,
  connectionUpdateSchema,
  oauthCallbackSchema,
  oauthStartSchema,
  providerConfigSchemas,
} from "@/schemas/knowledge-sync";
import type { ZodType } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  ConnectionProvider,
  ConnectionStatus,
  KnowledgeConnectionRow,
  KnowledgeConnectionView,
} from "@/types/knowledge";
import type {
  ConnectionCheck,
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

const SECRET_BOUND_FIELDS: Record<ConnectionProvider, readonly string[]> = {
  s3: ["preset", "endpoint", "region", "accessKeyId"],
  webdav: ["flavor", "baseUrl", "username"],
  git: ["flavor", "baseUrl"],
  google_drive: ["clientId"],
  onedrive: ["mode", "tenantId", "clientId"],
  confluence: ["flavor", "baseUrl", "email"],
  notion: [],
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

export type ConnectionDeps = { transport: (internal: boolean) => SyncTransport; now: () => number };

export const defaultConnectionDeps: ConnectionDeps = { transport: (internal) => guardedFetch(internal), now: Date.now };

const connectionInclude = { _count: { select: { sources: true } } } as const;

type ConnectionWithCount = KnowledgeConnectionRow & { _count: { sources: number } };

function jsonObject(value: Record<string, unknown>): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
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

export function connectionView(row: ConnectionWithCount): KnowledgeConnectionView {
  const provider = providerOf(row.provider);
  const secret = openSecret(row.sealedSecret);
  return {
    id: row.id,
    orgId: row.orgId,
    provider,
    name: row.name,
    authType: row.authType === "oauth" ? "oauth" : "static",
    config: recordOf(row.config),
    hasSecret: SECRET_FIELDS[provider].some((field) => Boolean(secret[field])),
    status: statusOf(row.status),
    lastError: row.lastError,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    sources: row._count.sources,
    createdAt: row.createdAt.toISOString(),
  };
}

function internalOf(row: Pick<KnowledgeConnectionRow, "config">): boolean {
  return recordOf(row.config).internal === true;
}

export function serviceUrl(provider: ConnectionProvider, config: Record<string, unknown>): string {
  switch (provider) {
    case "s3":
      return s3Endpoint(config);
    case "webdav":
      return davRoot(config);
    case "git":
      return gitApiBase(config);
    case "confluence":
      return confluenceApi(config);
    case "wikijs":
      return wikiEndpoint(config);
    default:
      return "";
  }
}

function assertServiceUrl(provider: ConnectionProvider, config: Record<string, unknown>, internal: boolean): void {
  const url = serviceUrl(provider, config);
  if (!url) return;
  if (/[{}]/.test(url) || !checkServerUrl(url, internal).ok) throw new Error("CONNECTION_URL_BLOCKED");
}

function validConfig(provider: ConnectionProvider, raw: Record<string, unknown>): Record<string, unknown> {
  return parse(providerConfigSchemas[provider] as ZodType<Record<string, unknown>>, raw);
}

function secretPatch(provider: ConnectionProvider, raw: Record<string, string>): SyncSecret {
  const patch: SyncSecret = {};
  for (const field of SECRET_FIELDS[provider]) {
    const value = (raw[field] ?? "").trim();
    if (value) patch[field] = value;
  }
  return patch;
}

function changed(fields: readonly string[], before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return fields.some((field) => JSON.stringify(before[field] ?? "") !== JSON.stringify(after[field] ?? ""));
}

export async function visibleKnowledgeConnection(session: AuthenticatedSession, id: string): Promise<ConnectionWithCount> {
  const row = id ? await prisma.knowledgeConnection.findUnique({ where: { id }, include: connectionInclude }) : null;
  if (!row || !inCompany(session, row.orgId)) throw new Error("NOT_FOUND");
  return row;
}

async function connectionScope(session: AuthenticatedSession, storeId: string): Promise<{ storeId: string; orgId: string | null }> {
  const store = await prisma.vectorStore.findUnique({ where: { id: storeId }, select: { id: true, orgId: true } });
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
  return connectionView(await prisma.knowledgeConnection.findUniqueOrThrow({ where: { id }, include: connectionInclude }));
}

function auditConfig(row: Pick<KnowledgeConnectionRow, "provider" | "name" | "orgId" | "config" | "status">) {
  return { provider: row.provider, name: row.name, orgId: row.orgId, config: recordOf(row.config), status: row.status };
}

export async function listKnowledgeConnections(rawStoreId: unknown): Promise<KnowledgeConnectionList> {
  const session = await requireKnowledge("manage");
  const scope = await connectionScope(session, parse(connectionStoreSchema, rawStoreId));
  const rows = await prisma.knowledgeConnection.findMany({
    where: { orgId: scope.orgId },
    include: connectionInclude,
    orderBy: { createdAt: "desc" },
    take: MAX_CONNECTIONS,
  });
  return {
    connections: rows.map(connectionView),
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
  const internal = !companyOf(session) && input.internal;
  const config = { ...validConfig(provider, input.config), internal };
  assertServiceUrl(provider, config, internal);
  const secret = secretPatch(provider, input.secret);
  if (SECRET_FIELDS[provider].some((field) => !secret[field])) throw new Error("CONNECTION_SECRET_REQUIRED");
  const count = await prisma.knowledgeConnection.count({ where: { orgId } });
  if (count >= MAX_CONNECTIONS) throw new Error("CONNECTION_LIMIT_REACHED");
  const authType = PROVIDER_INFO[provider].authType;
  const row = await prisma.knowledgeConnection.create({
    data: {
      orgId,
      provider,
      name: input.name,
      authType,
      config: jsonObject(config),
      sealedSecret: sealSecret(secret),
      status: usesAuthorizationCode(provider, config) ? "needs_auth" : "unverified",
      createdBy: session.user.id,
    },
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

export async function updateKnowledgeConnection(raw: unknown): Promise<ConnectionSaved> {
  const session = await requireKnowledge("manage");
  const input = parse(connectionUpdateSchema, raw);
  const before = await visibleKnowledgeConnection(session, input.id);
  const provider = providerOf(before.provider);
  const previous = recordOf(before.config);
  const next = validConfig(provider, input.config);
  const scopeMoved = changed(PROVIDER_SCOPE_FIELDS[provider], previous, next);
  const internal = companyOf(session) ? !scopeMoved && internalOf(before) : input.internal;
  const config: Record<string, unknown> = { ...next, internal, ...(previous.account ? { account: previous.account } : {}) };
  assertServiceUrl(provider, config, internal);
  const patch = secretPatch(provider, input.secret);
  const stored = openSecret(before.sealedSecret);
  const rebound = changed(SECRET_BOUND_FIELDS[provider], previous, next);
  if (rebound && SECRET_FIELDS[provider].some((field) => !patch[field])) throw new Error("CONNECTION_SECRET_REQUIRED");
  const dropGrant = rebound && oauthProvider(provider);
  const base = dropGrant ? {} : stored;
  const secret: SyncSecret = { ...base, ...patch };
  if (dropGrant || rebound) delete config.account;
  const reauth = dropGrant && usesAuthorizationCode(provider, config);
  const status = reauth ? "needs_auth" : rebound || Object.keys(patch).length ? "unverified" : before.status;
  const updated = await prisma.knowledgeConnection.updateMany({
    where: { id: before.id, sealedSecret: before.sealedSecret },
    data: {
      name: input.name,
      config: jsonObject(config),
      sealedSecret: sealSecret(secret),
      status,
      ...(status !== before.status ? { lastError: "", checkedAt: null } : {}),
      ...(dropGrant ? { expiresAt: null } : {}),
    },
  });
  if (updated.count !== 1) throw new Error("CONFLICT");
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.update",
    objectType: "knowledge_connection",
    objectId: before.id,
    before: auditConfig(before),
    after: { provider: before.provider, name: input.name, orgId: before.orgId, config, status, secretFields: Object.keys(patch) },
  });
  return { connection: await viewOf(before.id) };
}

export async function deleteKnowledgeConnection(rawId: unknown): Promise<{ id: string }> {
  const session = await requireKnowledge("manage");
  const row = await visibleKnowledgeConnection(session, parse(connectionIdSchema, rawId));
  const used = await prisma.knowledgeSource.count({ where: { connectionId: row.id } });
  if (used > 0) throw new Error("CONNECTION_IN_USE");
  await prisma.knowledgeConnection.deleteMany({ where: { id: row.id } });
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.delete",
    objectType: "knowledge_connection",
    objectId: row.id,
    before: auditConfig(row),
  });
  return { id: row.id };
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
  await prisma.knowledgeConnection.updateMany({
    where: { id },
    data: { status, lastError: lastError.slice(0, ERROR_CHARS), checkedAt: new Date() },
  });
}

const inflight = new Map<string, Promise<string>>();

async function obtainToken(id: string, deps: ConnectionDeps, signal: AbortSignal): Promise<string> {
  const key = `knowledge_connection_token:${id}`;
  for (let round = 0; round < TOKEN_WAIT_ROUNDS; round++) {
    const row = await prisma.knowledgeConnection.findUnique({ where: { id } });
    if (!row) throw new Error("NOT_FOUND");
    const runtime = runtimeOf(row);
    if (tokenFresh(runtime.secret, deps.now())) return runtime.secret.accessToken!;
    const lease = await acquireLease(key, TOKEN_LEASE_MS, deps.now());
    if (!lease) {
      await sleep(TOKEN_WAIT_MS, signal);
      continue;
    }
    try {
      const current = await prisma.knowledgeConnection.findUnique({ where: { id } });
      if (!current) throw new Error("NOT_FOUND");
      const latest = runtimeOf(current);
      if (tokenFresh(latest.secret, deps.now())) return latest.secret.accessToken!;
      const http = createSyncHttp({ transport: deps.transport(false), internal: false, signal });
      let grant;
      try {
        grant = await renewGrant(http, { provider: latest.provider, config: latest.config, secret: latest.secret, now: deps.now() });
      } catch (err) {
        if (syncCodeOf(err) === "CONNECTION_NEEDS_AUTH") {
          await prisma.knowledgeConnection.updateMany({
            where: { id, sealedSecret: current.sealedSecret },
            data: { status: "needs_auth", lastError: "CONNECTION_NEEDS_AUTH", checkedAt: new Date(deps.now()) },
          });
        }
        throw err;
      }
      await prisma.knowledgeConnection.updateMany({
        where: { id, sealedSecret: current.sealedSecret },
        data: {
          sealedSecret: sealSecret(withGrant(latest.secret, grant)),
          expiresAt: new Date(grant.expiresAt),
          ...(current.status === "needs_auth" ? {} : { status: "connected", lastError: "" }),
        },
      });
      return grant.accessToken;
    } finally {
      await releaseLease(key, lease);
    }
  }
  throw new SyncError("CONNECTION_UNREACHABLE");
}

export function connectionAccessToken(id: string, deps: ConnectionDeps = defaultConnectionDeps, signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<string> {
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
    accessToken: () =>
      input.runtime.authType === "oauth" ? connectionAccessToken(input.runtime.id, deps, input.signal) : Promise.resolve(""),
  };
}

export async function checkConnection(row: KnowledgeConnectionRow, deps: ConnectionDeps = defaultConnectionDeps): Promise<{ status: ConnectionStatus; lastError: string; check: ConnectionCheck | null }> {
  const runtime = runtimeOf(row);
  if (usesAuthorizationCode(runtime.provider, runtime.config) && !runtime.secret.refreshToken) {
    return { status: "needs_auth", lastError: "CONNECTION_NEEDS_AUTH", check: null };
  }
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  try {
    const ctx = connectorContext({ runtime, signal, fileBytes: 0, deps, budget: { requests: 20, bytes: 16 * 1024 * 1024, deadline: deps.now() + TEST_TIMEOUT_MS } });
    const check = await connectorFor(runtime.provider).test(ctx);
    return { status: "connected", lastError: "", check };
  } catch (err) {
    const syncCode = syncCodeOf(err);
    if (!syncCode) logger.warn("rag.connection_test_failed", { connectionId: row.id, provider: row.provider, ...errorFields(err) });
    const code = syncCode ? publicSyncCode(syncCode) : "CONNECTION_UNREACHABLE";
    const status: ConnectionStatus = code === "CONNECTION_NEEDS_AUTH" ? "needs_auth" : "error";
    return { status, lastError: code, check: null };
  }
}

async function storeCheck(row: KnowledgeConnectionRow, result: Awaited<ReturnType<typeof checkConnection>>, now: number): Promise<void> {
  const config = recordOf(row.config);
  const account = result.check?.account.slice(0, ERROR_CHARS) ?? "";
  await prisma.knowledgeConnection.updateMany({
    where: { id: row.id },
    data: {
      status: result.status,
      lastError: result.lastError.slice(0, ERROR_CHARS),
      checkedAt: new Date(now),
      ...(account ? { config: jsonObject({ ...config, account }) } : {}),
    },
  });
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
  if (!usesAuthorizationCode(runtime.provider, runtime.config)) throw new Error("VALIDATION");
  if (!redirectAllowed()) throw new Error("OAUTH_APP_URL");
  if (!runtime.secret.clientSecret) throw new Error("CONNECTION_SECRET_REQUIRED");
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
  const saved = await prisma.knowledgeConnection.updateMany({
    where: { id: row.id, sealedSecret: row.sealedSecret },
    data: { sealedSecret: sealSecret(secret) },
  });
  if (saved.count !== 1) throw new Error("CONFLICT");
  return { url: authorizeUrl({ provider: runtime.provider, config: runtime.config, state, verifier, redirectUri: knowledgeRedirectUri() }) };
}

export async function knowledgeOAuthReturn(rawState: unknown): Promise<string | null> {
  const state = typeof rawState === "string" ? rawState : "";
  const id = connectionOfState(state);
  const row = id ? await prisma.knowledgeConnection.findUnique({ where: { id }, select: { sealedSecret: true } }) : null;
  return row ? pendingStore(openSecret(row.sealedSecret), state) : null;
}

export async function completeKnowledgeOAuth(raw: unknown, deps: ConnectionDeps = defaultConnectionDeps): Promise<{ connectionId: string }> {
  const session = await requireKnowledge("manage");
  const input = parse(oauthCallbackSchema, raw);
  const id = connectionOfState(input.state);
  const row = id ? await prisma.knowledgeConnection.findUnique({ where: { id } }) : null;
  if (!row || !inCompany(session, row.orgId)) throw new Error("OAUTH_STATE_INVALID");
  const runtime = runtimeOf(row);
  const matches = pendingMatches(runtime.secret, {
    state: input.state,
    userId: session.user.id,
    sessionId: session.sessionId,
    orgId: row.orgId,
    now: deps.now(),
  });
  if (!matches) throw new Error("OAUTH_STATE_INVALID");
  const verifier = runtime.secret.oauthVerifier ?? "";
  const cleared = withoutPending(runtime.secret);
  const clearedSealed = sealSecret(cleared);
  const consumed = await prisma.knowledgeConnection.updateMany({
    where: { id: row.id, sealedSecret: row.sealedSecret },
    data: { sealedSecret: clearedSealed },
  });
  if (consumed.count !== 1) throw new Error("OAUTH_STATE_INVALID");
  if (input.error) throw new Error(input.error === "access_denied" ? "OAUTH_DENIED" : "CONNECTION_REJECTED");
  if (!input.code) throw new Error("OAUTH_STATE_INVALID");
  const http = createSyncHttp({ transport: deps.transport(false), internal: false, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  let grant;
  try {
    grant = await exchangeCode(http, {
      provider: runtime.provider,
      config: runtime.config,
      secret: cleared,
      code: input.code,
      verifier,
      redirectUri: knowledgeRedirectUri(),
      now: deps.now(),
    });
  } catch (err) {
    const code = syncCodeOf(err) ?? "CONNECTION_UNREACHABLE";
    await markConnection(row.id, code === "CONNECTION_NEEDS_AUTH" ? "needs_auth" : "error", code);
    throw new Error(code === "CONNECTION_NEEDS_AUTH" ? "CONNECTION_REJECTED" : code, { cause: err });
  }
  if (!grant.refreshToken) throw new Error("CONNECTION_NEEDS_AUTH");
  const sealedSecret = sealSecret(withGrant(cleared, grant));
  const stored = await prisma.knowledgeConnection.updateMany({
    where: { id: row.id, sealedSecret: clearedSealed },
    data: { sealedSecret, expiresAt: new Date(grant.expiresAt), status: "connected", lastError: "", checkedAt: new Date(deps.now()) },
  });
  if (stored.count !== 1) throw new Error("CONFLICT");
  const fresh = await prisma.knowledgeConnection.findUniqueOrThrow({ where: { id: row.id } });
  await storeCheck(fresh, await checkConnection(fresh, deps), deps.now());
  await writeAudit({
    actor: session.user.id,
    action: "knowledge_connection.oauth_connect",
    objectType: "knowledge_connection",
    objectId: row.id,
    after: { provider: row.provider, orgId: row.orgId },
  });
  return { connectionId: row.id };
}

export async function syncRuntime(connectionId: string | null, storeOrgId: string | null): Promise<KnowledgeConnectionRow> {
  const row = connectionId ? await prisma.knowledgeConnection.findUnique({ where: { id: connectionId } }) : null;
  if (!row || row.orgId !== storeOrgId) throw new Error("CONNECTION_NOT_FOUND");
  if (row.status === "needs_auth") throw new Error("CONNECTION_NEEDS_AUTH");
  return row;
}
