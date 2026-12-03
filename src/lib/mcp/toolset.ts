import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db from "@/lib/db/prisma";
import { asStringArray } from "@/lib/gateway/core";
import { hostedAuth, mcpAuthFor, mcpCapabilities, withQueryAuth } from "@/lib/mcp/auth";
import { MCP_REQUEST_TIMEOUT_MS, McpClient, toolSpecs } from "@/lib/mcp/client";
import { callHosted, hostedSpec } from "@/lib/mcp/hosted";
import { callKnowledge, KNOWLEDGE_TOOL_TIMEOUT_MS, knowledgeSpec } from "@/lib/mcp/knowledge-tools";
import { callMedia, MEDIA_TOOL_TIMEOUT_MS, mediaSpec } from "@/lib/mcp/media";
import { chainOf, classifyTools, defaultAccessOf, effectiveServers, ruleAccessOf, toolActionsOf } from "@/lib/mcp/resolve";
import { bindTools } from "@/lib/mcp/tool-names";
import { guardedFetch } from "@/lib/mcp/transport";
import { MCP_STATIC_AUTH_TYPES, installedAuthName } from "@/schemas/mcp";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { JsonMap, Principal } from "@/types/gateway";
import type {
  McpAuth,
  McpAuthType,
  McpChain,
  McpConnection,
  McpExecutor,
  McpFetch,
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

type AssignmentFields = ModelAccessor<Contract, "McpAssignment", "public">;
type AssignmentTools = ModelCallbackTools<Contract, "McpAssignment", "public">;
type ServerFields = ModelAccessor<Contract, "McpServer", "public">;
type ServerTools = ModelCallbackTools<Contract, "McpServer", "public">;
type ChainColumn = "orgId" | "teamId" | "projectId" | "memberId" | "keyId";

function chainConditions(chain: McpChain): [ChainColumn, string][] {
  const columns: [ChainColumn, string][] = [
    ["orgId", chain.orgId],
    ["teamId", chain.teamId],
    ["projectId", chain.projectId],
    ["memberId", chain.memberId],
    ["keyId", chain.keyId],
  ];
  return columns.filter(([, value]) => Boolean(value));
}

function inChainOf(conditions: [ChainColumn, string][]) {
  return (assignment: AssignmentFields, { fns }: AssignmentTools) =>
    fns.or(...conditions.map(([column, value]) => assignment[column].eq(value)));
}

function offeredTo(conditions: [ChainColumn, string][]) {
  return (server: ServerFields, { fns }: ServerTools) =>
    conditions.length ? fns.or(server.global.eq(true), server.assignments.some(inChainOf(conditions))) : server.global.eq(true);
}

type InstallationLoginRow = { id: string; authType: string; oauthLogin: { status: string } | null };

function usesInstallationLogin(
  row: { kind: string; template: boolean; authType: string; oauthGrant: string },
  installation: InstallationLoginRow | undefined,
): installation is InstallationLoginRow {
  return Boolean(row.template && installation?.authType === "oauth" && installationOAuthAllowed(row));
}

function signedIn(row: {
  kind: string;
  template: boolean;
  authType: string;
  oauthGrant: string;
  oauthLogin?: { status: string } | null;
  installations: InstallationLoginRow[];
}): boolean {
  if (row.authType !== "oauth" || row.oauthGrant === "client_credentials") return true;
  const installation = row.installations[0];
  if (usesInstallationLogin(row, installation)) return installation.oauthLogin?.status === "active";
  return row.oauthLogin?.status === "active";
}

export async function loadMcpServers(chain: McpChain) {
  const conditions = chainConditions(chain);
  const enabled = db.orm.public.McpServer.where({ enabled: true });
  const serverIds = [...(chain.serverIds ?? [])];
  const scoped = serverIds.length ? enabled.where((server) => server.id.in(serverIds)) : enabled;
  const offered = scoped.where(offeredTo(conditions));
  const anyOffered = await offered.select("id").first();
  if (!anyOffered) return { servers: [], records: new Map<string, McpServerRecord>() };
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
      "template",
      "toolsRestricted",
      "allowedTools",
      "tools",
      "toolActions",
    )
    .include("oauthLogin", (login) => login.select("status"))
    .include("installations", (installations) =>
      installations
        .where({ orgId: chain.orgId || "__none__", enabled: true })
        .select("id", "baseUrl", "authType", "authHeader", "authSecret")
        .include("oauthLogin", (login) => login.select("status")),
    )
    .include("assignments", (assignments) =>
      (conditions.length ? assignments.where(inChainOf(conditions)) : assignments.where({ id: "__none__" })).select(
        "serverId",
        "orgId",
        "teamId",
        "projectId",
        "memberId",
        "keyId",
        "access",
        "extraTools",
        "blockedTools",
      ),
    )
    .orderBy((server) => server.name.asc())
    .all();
  const records = new Map<string, McpServerRecord>();
  for (const row of rows) records.set(row.id, serverRecord(row));
  const servers = effectiveServers(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      defaultAccess: defaultAccessOf(row),
      enabled: row.enabled && signedIn(row),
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
  const byId = new Map(rows.map((row) => [row.id, row]));
  const visible = servers.filter((server) => {
    const row = byId.get(server.serverId);

    const record = records.get(server.serverId);
    if (!row || !record || !row.template) return true;
    const installation = row.installations[0];
    if (!installation) return false;
    if (record.kind !== "hosted") {
      if (usesInstallationLogin(row, installation)) records.set(server.serverId, { ...record, installationId: installation.id });
      return true;
    }
    const authType = installedAuthType(installation.authType);
    if (authType !== "none" && !installation.authSecret) return false;
    records.set(server.serverId, {
      ...record,
      url: installation.baseUrl || record.url,
      authType,
      authHeader: installedAuthName(authType, installation.authHeader, row),
      authSecret: installation.authSecret,
    });
    return true;
  });
  return { servers: visible, records };
}

function changed(record: McpServerRecord, connection: McpConnection | null): connection is McpConnection {
  return Boolean(
    connection && (connection.transport !== record.transport || connection.protocolVersion !== record.protocolVersion),
  );
}

export function createExecutor(
  records: Map<string, McpServerRecord>,
  fetchFor: (internal: boolean) => McpFetch = guardedFetch,
  remember: (serverId: string, connection: McpConnection) => Promise<void> = rememberConnection,
  principal: Principal | null = null,
  upstream: { capabilities?: JsonMap; timeoutMs?: number } = {},
): McpExecutor {
  const sessions = new Map<string, McpClient>();
  const session = (record: McpServerRecord) => {
    const existing = sessions.get(record.id);
    if (existing) return existing;
    const client = mcpClientFor(record, fetchFor(record.internal), upstream);
    sessions.set(record.id, client);
    return client;
  };
  return {
    async call(bound, args, signal, hooks) {
      const record = records.get(bound.serverId);
      if (!record) return { text: "This tool is no longer available.", isError: true };
      if (record.kind === "media") return callMedia(record.media, bound.tool.name, args, principal, fetchFor(false), signal);
      if (record.kind === "knowledge") return callKnowledge(record.knowledge, bound.tool.name, args, principal, signal);
      if (record.kind === "hosted") {
        return callHosted(record.url, record.internal, record.spec, bound.tool.name, args, signal, fetchFor(record.internal), hostedAuth(record));
      }
      return session(record).callTool(bound.tool.name, args, signal, bound.tool.inputSchema, hooks);
    },
    timeoutMs(bound) {
      const kind = records.get(bound.serverId)?.kind;
      if (kind === "media") return MEDIA_TOOL_TIMEOUT_MS;
      return kind === "knowledge" ? KNOWLEDGE_TOOL_TIMEOUT_MS : (upstream.timeoutMs ?? MCP_REQUEST_TIMEOUT_MS);
    },
    async close() {
      const open = [...sessions.entries()];
      sessions.clear();
      await Promise.all(open.map(([, client]) => client.close()));
      for (const [serverId, client] of open) {
        const record = records.get(serverId);
        const connection = client.connection;
        if (!record || !changed(record, connection)) continue;
        await remember(serverId, connection).catch((err) => {
          logger.warn("mcp.connection_store_failed", { serverId, ...errorFields(err) });
        });
      }
    },
  };
}

export async function mcpToolsetFor(
  req: Request,
  principal: Principal,
  reservedNames: Iterable<string>,
): Promise<McpToolset | null> {
  if (mcpOptedOut(req.headers)) return null;
  const { servers, records } = await loadMcpServers(chainOf(principal));
  const tools = bindTools(servers, reservedNames);
  if (!tools.length) return null;
  return { tools, byName: new Map(tools.map((tool) => [tool.name, tool])), executor: createExecutor(records, guardedFetch, rememberConnection, principal) };
}
