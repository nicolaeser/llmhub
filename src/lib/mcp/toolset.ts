import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { hostedAuth, mcpAuthFor, mcpCapabilities, withQueryAuth } from "@/lib/mcp/auth";
import { MCP_REQUEST_TIMEOUT_MS, McpClient, toolSpecs } from "@/lib/mcp/client";
import { callHosted, hostedSpec } from "@/lib/mcp/hosted";
import { hostedFileStore } from "@/lib/mcp/hosted-files";
import { callKnowledge, KNOWLEDGE_TOOL_TIMEOUT_MS, knowledgeSpec } from "@/lib/mcp/knowledge-tools";
import { callMedia, MEDIA_TOOL_TIMEOUT_MS, mediaSpec } from "@/lib/mcp/media";
import { chainIds, chainOf, classifyTools, defaultAccessOf, effectiveServers, ruleAccessOf, toolActionsOf } from "@/lib/mcp/resolve";
import { instanceBoundTools, pickInstance, upstreamTool } from "@/lib/mcp/instance-arg";
import { allocateTools, MAX_MCP_TOOLS, type McpToolDrop } from "@/lib/mcp/tool-names";
import { guardedFetch } from "@/lib/mcp/transport";
import { offersDefaultInstance } from "@/lib/mcp/default-instance";
import { MCP_DEFAULT_INSTANCE_SLUG } from "@/lib/mcp/instance-slug";
import { rememberedInstanceConnection, rememberInstanceConnection } from "@/lib/mcp/instance-connections";
import { MCP_STATIC_AUTH_TYPES, authUsesName, installedAuthName } from "@/schemas/mcp";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { JsonMap, Principal } from "@/types/gateway";
import type {
  McpAuth,
  McpAuthType,
  McpBoundTool,
  McpChain,
  McpConnection,
  McpCredentialFallback,
  McpCredentialMode,
  McpExecutor,
  McpFetch,
  McpInstanceConnection,
  McpInstanceScope,
  McpOAuthGrant,
  McpServerKind,
  McpServerRecord,
  McpStaticAuthType,
  McpToolset,
  McpTransport,
} from "@/types/mcp";

export const MCP_OPT_OUT_HEADER = "x-llmhub-mcp";

const OPT_OUT_VALUES = new Set(["off", "0", "false", "none", "disabled"]);

export function mcpOptedOut(headers: Headers): boolean {
  return OPT_OUT_VALUES.has(headers.get(MCP_OPT_OUT_HEADER)?.trim().toLowerCase() ?? "");
}

export function isStaticAuthType(value: string): value is McpStaticAuthType {
  return MCP_STATIC_AUTH_TYPES.some((type) => type === value);
}

export function installedAuthType(value: string): McpStaticAuthType {
  return isStaticAuthType(value) ? value : "bearer";
}

export function installAuthTypeOf(value: string): McpAuthType {
  return value === "oauth" ? "oauth" : installedAuthType(value);
}

export function installationOAuthAllowed(server: { kind?: string; authType: string; oauthGrant: string }): boolean {
  return serverKindOf(server.kind) === "remote" && server.authType === "oauth" && server.oauthGrant === "authorization_code";
}

export function isCredentialMode(value: unknown): value is McpCredentialMode {
  return value === "shared" || value === "company" || value === "person";
}

export function isCredentialFallback(value: unknown): value is McpCredentialFallback {
  return value === "none" || value === "company" || value === "shared";
}

export function credentialModeOf(row: { credentialMode?: string; kind?: string }): McpCredentialMode {
  const kind = serverKindOf(row.kind);
  if (kind === "media" || kind === "knowledge") return "shared";
  return isCredentialMode(row.credentialMode) ? row.credentialMode : "shared";
}

export function installableMode(mode: McpCredentialMode, fallback: McpCredentialFallback): boolean {
  return mode === "company" || (mode === "person" && fallback === "company");
}

export function credentialFallbackOf(value: string | undefined): McpCredentialFallback {
  return isCredentialFallback(value) ? value : "none";
}

export function isAuthType(value: string): value is McpAuthType {
  return isStaticAuthType(value) || value === "oauth";
}

export function isOAuthGrant(value: string): value is McpOAuthGrant {
  return value === "authorization_code" || value === "client_credentials";
}

export function isTransport(value: string): value is McpTransport {
  return value === "streamable_http" || value === "sse";
}

export function serverKindOf(kind: string | undefined): McpServerKind {
  return kind === "hosted" || kind === "media" || kind === "knowledge" ? kind : "remote";
}

export function serverRecord(row: {
  id: string;
  name: string;
  url: string;
  authType: string;
  authHeader: string;
  authSecret: string;
  internal: boolean;
  oauthGrant: string;
  oauthClientId: string;
  oauthScopes: string;
  transport: string;
  protocolVersion: string;
  kind?: string;
  spec?: unknown;
}): McpServerRecord {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    authType: isAuthType(row.authType) ? row.authType : "none",
    authHeader: row.authHeader,
    authSecret: row.authSecret,
    internal: row.internal,
    oauthGrant: isOAuthGrant(row.oauthGrant) ? row.oauthGrant : "authorization_code",
    oauthClientId: row.oauthClientId,
    oauthScopes: row.oauthScopes,
    transport: isTransport(row.transport) ? row.transport : "streamable_http",
    protocolVersion: row.protocolVersion,
    kind: serverKindOf(row.kind),
    spec: hostedSpec(row.spec),
    media: mediaSpec(row.spec),
    knowledge: knowledgeSpec(row.spec),
  };
}

export function connectionOf(record: Pick<McpServerRecord, "transport" | "protocolVersion">): McpConnection {
  return { transport: record.transport, protocolVersion: record.protocolVersion };
}

export function mcpClientFor(
  record: McpServerRecord,
  fetch: McpFetch,
  options: { timeoutMs?: number; auth?: McpAuth; capabilities?: JsonMap } = {},
): McpClient {
  const declared = mcpCapabilities(record);
  return new McpClient({
    url: record.url,
    fetch: withQueryAuth(fetch, record),
    auth: options.auth ?? mcpAuthFor(record, fetch),
    connection: connectionOf(record),
    capabilities: options.capabilities ? { ...(declared ?? {}), ...options.capabilities } : declared,
    timeoutMs: options.timeoutMs,
  });
}

export async function rememberConnection(serverId: string, connection: McpConnection): Promise<void> {
  await db.orm.public.McpServer.where({ id: serverId }).updateAndCount(connection);
}

const NEGOTIATED: McpConnection = { transport: "streamable_http", protocolVersion: "" };

export function instanceTarget(base: McpServerRecord, instanceId: string, url: string): McpServerRecord {
  const remembered = instanceId ? rememberedInstanceConnection(instanceId, url) : null;
  const connection = remembered ?? (url === base.url ? connectionOf(base) : NEGOTIATED);
  return { ...base, url, ...connection, ...(instanceId ? { instanceId } : {}) };
}

export async function rememberRecordConnection(record: McpServerRecord, connection: McpConnection): Promise<void> {
  if (record.instanceId) {
    rememberInstanceConnection(record.instanceId, record.url, connection);
    return;
  }
  await rememberConnection(record.id, connection);
}

type AssignmentFields = ModelAccessor<Contract, "McpAssignment", "public">;
type AssignmentTools = ModelCallbackTools<Contract, "McpAssignment", "public">;
type ServerFields = ModelAccessor<Contract, "McpServer", "public">;
type ServerTools = ModelCallbackTools<Contract, "McpServer", "public">;
type ChainColumn = "orgId" | "teamId" | "projectId" | "memberId" | "userId" | "keyId";

export function chainConditions(chain: McpChain): [ChainColumn, string][] {
  const ids = chainIds(chain);
  const columns: [ChainColumn, string][] = [
    ["orgId", ids.org],
    ["teamId", ids.team],
    ["projectId", ids.project],
    ["memberId", ids.member],
    ["userId", ids.user],
    ["keyId", ids.key],
  ];
  return columns.filter(([, value]) => Boolean(value));
}

export function inChainOf(conditions: [ChainColumn, string][]) {
  return (assignment: AssignmentFields, { fns }: AssignmentTools) =>
    fns.or(...conditions.map(([column, value]) => assignment[column].eq(value)));
}

function offeredTo(conditions: [ChainColumn, string][]) {
  return (server: ServerFields, { fns }: ServerTools) =>
    conditions.length ? fns.or(server.global.eq(true), server.assignments.some(inChainOf(conditions))) : server.global.eq(true);
}

export type InstallationCredentialRow = {
  id: string;
  baseUrl: string;
  authType: string;
  authHeader: string;
  authSecret: string;
  oauthLogin?: { status: string } | null;
};

export type PersonalCredentialRow = {
  id: string;
  authType: string;
  authHeader: string;
  authSecret: string;
  oauthLogin?: { status: string } | null;
};

export type CredentialServerRow = {
  kind?: string;
  credentialMode?: string;
  credentialFallback?: string;
  authType: string;
  authHeader: string;
  oauthGrant: string;
  oauthLogin?: { status: string } | null;
  installations?: InstallationCredentialRow[];
  userCredentials?: PersonalCredentialRow[];
};

export type InstanceRow = InstallationCredentialRow & {
  orgId: string | null;
  name: string;
  slug: string | null;
  enabled: boolean;
};

export type InstanceCredentialRow = PersonalCredentialRow & {
  instanceKey: string;
};

export type InstanceServerRow = Omit<CredentialServerRow, "installations" | "userCredentials"> & {
  id: string;
  name: string;
  url: string;
  authSecret: string;
  internal: boolean;
  oauthClientId: string;
  oauthScopes: string;
  transport: string;
  protocolVersion: string;
  kind?: string;
  spec?: unknown;
  installations?: InstanceRow[];
  userCredentials?: InstanceCredentialRow[];
};

export function instanceSlugOf(row: { id: string; slug: string | null }): string {
  return row.slug || row.id;
}

export function instanceScopeOf(row: { orgId: string | null }): McpInstanceScope {
  return row.orgId ? "company" : "platform";
}

function bySlug<T extends { id: string; slug: string | null }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => instanceSlugOf(a).localeCompare(instanceSlugOf(b)));
}

function instanceBase(base: McpServerRecord, row: InstanceRow): McpServerRecord {
  return instanceTarget(base, row.id, row.baseUrl || base.url);
}

function connection(row: InstanceRow, credential: McpInstanceConnection["credential"], record: McpServerRecord): McpInstanceConnection {
  return {
    id: row.id,
    slug: instanceSlugOf(row),
    name: row.name || instanceSlugOf(row),
    scope: instanceScopeOf(row),
    orgId: row.orgId,
    credential,
    record,
  };
}

function defaultConnection(name: string, credential: McpInstanceConnection["credential"], record: McpServerRecord): McpInstanceConnection {
  return { id: null, slug: MCP_DEFAULT_INSTANCE_SLUG, name, scope: "default", orgId: null, credential, record };
}

function personalOn(row: InstanceServerRow, base: McpServerRecord, credential: InstanceCredentialRow | undefined): McpServerRecord | null {
  return credential ? applyPersonalCredential(row, base, credential) : null;
}

export function visibleInstances(row: InstanceServerRow, chain: Pick<McpChain, "orgId">): McpInstanceConnection[] {
  const base = serverRecord(row);
  if (base.kind === "media" || base.kind === "knowledge") return [defaultConnection(row.name, "server", base)];
  const mode = credentialModeOf(row);
  const fallback = mode === "person" ? credentialFallbackOf(row.credentialFallback) : "none";
  const enabled = (row.installations ?? []).filter((item) => item.enabled);
  const platform = bySlug(enabled.filter((item) => !item.orgId));
  const company = installableMode(mode, fallback) && chain.orgId ? bySlug(enabled.filter((item) => item.orgId === chain.orgId)) : [];
  const personal = new Map((row.userCredentials ?? []).map((credential) => [credential.instanceKey, credential]));
  const own = personal.get("");
  const result: McpInstanceConnection[] = [];

  if (mode === "shared") {
    const shared = applyShared(row, base, false);
    if (shared) result.push(defaultConnection(row.name, "server", shared));
  } else if (mode === "person" && offersDefaultInstance(mode, fallback)) {
    const mine = personalOn(row, base, own);
    if (mine) result.push(defaultConnection(row.name, "personal", mine));
    else if (fallback === "shared") {
      const shared = applyShared(row, base, true);
      if (shared) result.push(defaultConnection(row.name, "server", shared));
    }
  }

  for (const instance of platform) {
    const target = instanceBase(base, instance);
    if (mode === "person") {
      const mine = personalOn(row, target, personal.get(instance.id));
      if (mine) result.push(connection(instance, "personal", mine));
      else if (fallback === "shared") {
        const shared = applyInstallation(row, base, instance);
        if (shared) result.push(connection(instance, "instance", shared));
      }
      continue;
    }
    const record = applyInstallation(row, base, instance);
    if (record) result.push(connection(instance, "instance", record));
  }

  for (const instance of company) {
    const target = instanceBase(base, instance);
    if (mode === "person") {
      const sameUrl = target.url === base.url;
      const mine = personalOn(row, target, personal.get(instance.id) ?? (sameUrl ? own : undefined));
      if (mine) {
        result.push(connection(instance, "personal", mine));
        continue;
      }
    }
    const record = applyInstallation(row, base, instance);
    if (record) result.push(connection(instance, "instance", record));
  }
  return result;
}

export function instanceConnection(connections: readonly McpInstanceConnection[], slug?: string | null): McpInstanceConnection | null {
  if (!slug) return connections.length === 1 ? connections[0]! : null;
  return connections.find((item) => item.slug === slug) ?? null;
}

export function personalCredentialWhere(chain: Pick<McpChain, "memberId" | "projectId" | "userId">) {
  if (chain.memberId) return { memberId: chain.memberId, enabled: true };
  if (!chain.projectId && chain.userId) return { userId: chain.userId, enabled: true };
  return { id: "__none__" };
}

export function applyShared(row: CredentialServerRow, base: McpServerRecord, strictStatic: boolean): McpServerRecord | null {
  if (base.authType === "oauth") {
    if (base.oauthGrant === "client_credentials") return base;
    return row.oauthLogin?.status === "active" ? base : null;
  }
  if (strictStatic && base.authType !== "none" && !base.authSecret) return null;
  return base;
}

export function applyCompany(row: CredentialServerRow, base: McpServerRecord): McpServerRecord | null {
  const installation = (row.installations ?? [])[0];
  return installation ? applyInstallation(row, base, installation) : null;
}

export function applyInstallation(
  row: CredentialServerRow,
  base: McpServerRecord,
  installation: InstallationCredentialRow,
): McpServerRecord | null {
  if (installation.authType === "oauth") {
    if (!installationOAuthAllowed(row) || installation.oauthLogin?.status !== "active") return null;
    return { ...instanceTarget(base, installation.id, installation.baseUrl || base.url), authType: "oauth", installationId: installation.id };
  }
  const authType = installedAuthType(installation.authType);
  if (authType !== "none" && !installation.authSecret) return null;
  const authHeader = installedAuthName(authType, installation.authHeader, row);
  if (authUsesName(authType) && !authHeader) return null;
  return {
    ...instanceTarget(base, installation.id, installation.baseUrl || base.url),
    authType,
    authHeader,
    authSecret: authType === "none" ? "" : installation.authSecret,
    installationId: installation.id,
  };
}

export function applyPersonal(row: CredentialServerRow, base: McpServerRecord): McpServerRecord | null {
  const credential = (row.userCredentials ?? [])[0];
  return credential ? applyPersonalCredential(row, base, credential) : null;
}

export function applyPersonalCredential(
  row: CredentialServerRow,
  base: McpServerRecord,
  credential: PersonalCredentialRow,
): McpServerRecord | null {
  if (credential.authType === "oauth") {
    if (!installationOAuthAllowed(row) || credential.oauthLogin?.status !== "active") return null;
    return { ...base, authType: "oauth", credentialId: credential.id };
  }
  const authType = installedAuthType(credential.authType);
  if (authType !== "none" && !credential.authSecret) return null;
  const authHeader = installedAuthName(authType, credential.authHeader, row);
  if (authUsesName(authType) && !authHeader) return null;
  return {
    ...base,
    authType,
    authHeader,
    authSecret: authType === "none" ? "" : credential.authSecret,
    credentialId: credential.id,
  };
}

export async function loadMcpServers(chain: McpChain) {
  const conditions = chainConditions(chain);
  const enabled = db.orm.public.McpServer.where({ enabled: true });
  const serverIds = [...(chain.serverIds ?? [])];
  const scoped = serverIds.length ? enabled.where((server) => server.id.in(serverIds)) : enabled;
  const offered = scoped.where(offeredTo(conditions));
  const anyOffered = await offered.select("id").first();
  if (!anyOffered) {
    return {
      servers: [],
      records: new Map<string, McpServerRecord>(),
      connections: new Map<string, McpInstanceConnection[]>(),
      lackingCredentials: [],
      granted: [],
    };
  }
  const rows = await offered
    .select(
      "id",
      "name",
      "url",
      "authType",
      "authHeader",
      "authSecret",
      "oauthGrant",
      "oauthClientId",
      "oauthScopes",
      "transport",
      "protocolVersion",
      "kind",
      "spec",
      "internal",
      "enabled",
      "global",
      "globalAccess",
      "credentialMode",
      "credentialFallback",
      "toolsRestricted",
      "allowedTools",
      "tools",
      "toolActions",
    )
    .include("oauthLogin", (login) => login.select("status"))
    .include("installations", (installations) =>
      installations
        .where({ enabled: true })
        .where((installation, { fns }) => fns.or(installation.orgId.isNull(), installation.orgId.eq(chain.orgId || "__none__")))
        .select("id", "orgId", "name", "slug", "enabled", "baseUrl", "authType", "authHeader", "authSecret")
        .include("oauthLogin", (login) => login.select("status"))
        .orderBy([(installation) => installation.createdAt.asc(), (installation) => installation.id.asc()]),
    )
    .include("userCredentials", (credentials) =>
      credentials
        .where(personalCredentialWhere(chain))
        .select("id", "instanceKey", "authType", "authHeader", "authSecret")
        .include("oauthLogin", (login) => login.select("status")),
    )
    .include("assignments", (assignments) =>
      (conditions.length ? assignments.where(inChainOf(conditions)) : assignments.where({ id: "__none__" })).select(
        "serverId",
        "orgId",
        "teamId",
        "projectId",
        "memberId",
        "userId",
        "keyId",
        "access",
        "extraTools",
        "blockedTools",
      ),
    )
    .orderBy((server) => server.name.asc())
    .all();
  const records = new Map<string, McpServerRecord>();
  const connections = new Map<string, McpInstanceConnection[]>();
  for (const row of rows) {
    const visible = visibleInstances(row, chain);
    if (!visible.length) continue;
    records.set(row.id, visible[0]!.record);
    connections.set(row.id, visible);
  }
  const granted = effectiveServers(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      defaultAccess: defaultAccessOf(row),
      enabled: row.enabled,
      toolsRestricted: row.toolsRestricted,
      allowedTools: asStringArray(row.allowedTools),
      tools: classifyTools(toolSpecs(row.tools), toolActionsOf(row.toolActions)),
    })),
    rows.flatMap((row) =>
      row.assignments.map((rule) => ({
        ...rule,
        access: ruleAccessOf(rule.access),
        extraTools: asStringArray(rule.extraTools),
        blockedTools: asStringArray(rule.blockedTools),
      })),
    ),
    chain,
  );
  const servers = granted.filter((server) => records.has(server.serverId));
  const lackingCredentials = granted.filter((server) => !records.has(server.serverId)).map((server) => server.serverId);
  return { servers, records, connections, lackingCredentials, granted };
}

function changed(record: McpServerRecord, connection: McpConnection | null): connection is McpConnection {
  return Boolean(connection && (connection.transport !== record.transport || connection.protocolVersion !== record.protocolVersion));
}

type ExecutorTarget = { ok: true; record: McpServerRecord; args: JsonMap; key: string } | { ok: false; message: string };

type ExecutorSession = { client: McpClient; record: McpServerRecord };

const GONE = "This tool is no longer available.";

export function executorTarget(
  bound: McpBoundTool,
  args: JsonMap,
  records: ReadonlyMap<string, McpServerRecord>,
  connections: ReadonlyMap<string, readonly McpInstanceConnection[]>,
): ExecutorTarget {
  const choices = connections.get(bound.serverId);
  if (choices?.length) {
    const picked = pickInstance(choices, args, bound.instanceArg);
    if (!picked.ok) return picked;
    const { instance } = picked;
    return {
      ok: true,
      record: instance.record,
      args: picked.args,
      key: `${bound.serverId}\u0000${instance.slug}`,
    };
  }
  const record = records.get(bound.serverId);
  if (!record || bound.instanceArg) return { ok: false, message: GONE };
  return { ok: true, record, args, key: bound.serverId };
}

export function createExecutor(
  records: Map<string, McpServerRecord>,
  fetchFor: (internal: boolean) => McpFetch = guardedFetch,
  remember: (record: McpServerRecord, connection: McpConnection) => Promise<void> = rememberRecordConnection,
  principal: Principal | null = null,
  upstream: { capabilities?: JsonMap; timeoutMs?: number } = {},
  connections: ReadonlyMap<string, readonly McpInstanceConnection[]> = new Map(),
): McpExecutor {
  const sessions = new Map<string, ExecutorSession>();
  const session = (key: string, record: McpServerRecord) => {
    const existing = sessions.get(key);
    if (existing) return existing.client;
    const client = mcpClientFor(record, fetchFor(record.internal), upstream);
    sessions.set(key, { client, record });
    return client;
  };
  return {
    async call(bound, args, signal, hooks) {
      const target = executorTarget(bound, args, records, connections);
      if (!target.ok) return { text: target.message, isError: true };
      const { record } = target;
      if (record.kind === "media") return callMedia(record.media, bound.tool.name, target.args, principal, fetchFor(false), signal);
      if (record.kind === "knowledge") return callKnowledge(record.knowledge, bound.tool.name, target.args, principal, signal);
      if (record.kind === "hosted") {
        const context = principal ? { files: hostedFileStore(principal) } : {};
        return callHosted(
          record.url,
          record.internal,
          record.spec,
          bound.tool.name,
          target.args,
          signal,
          fetchFor(record.internal),
          hostedAuth(record),
          context,
        );
      }
      return session(target.key, record).callTool(bound.tool.name, target.args, signal, upstreamTool(bound).inputSchema, hooks);
    },
    timeoutMs(bound) {
      const kind = (records.get(bound.serverId) ?? connections.get(bound.serverId)?.[0]?.record)?.kind;
      if (kind === "media") return MEDIA_TOOL_TIMEOUT_MS;
      return kind === "knowledge" ? KNOWLEDGE_TOOL_TIMEOUT_MS : (upstream.timeoutMs ?? MCP_REQUEST_TIMEOUT_MS);
    },
    async close() {
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.all(open.map(({ client }) => client.close()));
      for (const { client, record } of open) {
        const connection = client.connection;
        if (!changed(record, connection)) continue;
        await remember(record, connection).catch((err) => {
          logger.warn("mcp.connection_store_failed", { serverId: record.id, ...errorFields(err) });
        });
      }
    },
  };
}

const DROP_REPORT_MS = 15 * 60_000;
const DROP_REPORT_KEYS = 1_000;
const DROP_SAMPLE = 20;
const DROP_STATE_KEY = Symbol.for("llmhub.mcp.dropped-tools");

function dropReports(): Map<string, number> {
  const g = globalThis as unknown as Record<symbol, Map<string, number>>;
  g[DROP_STATE_KEY] ??= new Map();
  return g[DROP_STATE_KEY];
}

export function reportDroppedTools(caller: string, dropped: readonly McpToolDrop[], now = Date.now()): boolean {
  const signature = `${caller}\u0000${dropped.map((entry) => `${entry.serverId}:${entry.kept}/${entry.offered}`).join(",")}`;
  const reports = dropReports();
  const last = reports.get(signature);
  if (last !== undefined && now - last < DROP_REPORT_MS) return false;
  reports.delete(signature);
  reports.set(signature, now);
  while (reports.size > DROP_REPORT_KEYS) {
    const oldest = reports.keys().next().value;
    if (oldest === undefined) break;
    reports.delete(oldest);
  }
  logger.info("mcp.tools_dropped", {
    limit: MAX_MCP_TOOLS,
    servers: dropped.map((entry) => ({
      serverId: entry.serverId,
      offered: entry.offered,
      kept: entry.kept,
      dropped: entry.dropped.slice(0, DROP_SAMPLE),
    })),
  });
  return true;
}

export async function mcpToolsetFor(req: Request, principal: Principal, reservedNames: Iterable<string>): Promise<McpToolset | null> {
  if (mcpOptedOut(req.headers)) return null;
  const chain = chainOf(principal);
  const { servers, records, connections } = await loadMcpServers(chain);
  const binding = allocateTools(servers, reservedNames);
  if (binding.dropped.length) reportDroppedTools(chain.keyId || principal.actor, binding.dropped);
  const tools = instanceBoundTools(binding.tools, (serverId) => connections.get(serverId) ?? []);
  if (!tools.length) return null;
  return {
    tools,
    byName: new Map(tools.map((tool) => [tool.name, tool])),
    executor: createExecutor(records, guardedFetch, rememberRecordConnection, principal, {}, connections),
  };
}
