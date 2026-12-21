import "server-only";
import db from "@/lib/db/prisma";
import { logger } from "@/lib/logging/logger";
import {
  carriesStructuredContent,
  INVALID_PARAMS,
  isInputRequired,
  McpEndpointError,
  toolCard,
  type McpCallContext,
  type McpEndpointFeatures,
  type McpEndpointTools,
  type McpServerInfo,
} from "@/lib/mcp/endpoint";
import { kbFeatures } from "@/lib/mcp/kb-resources";
import {
  relayHooks,
  scrubRecordSecrets,
  UPSTREAM_ELICITING_TIMEOUT_MS,
  upstreamCapabilities,
  upstreamCapabilitiesFor,
  upstreamFeatures,
} from "@/lib/mcp/upstream";
import { mcpEndpointPath, mcpInstanceEndpointPath, MCP_SYSTEM_PATH } from "@/lib/mcp/endpoint-paths";
import { instanceBoundTools, pickInstance } from "@/lib/mcp/instance-arg";
import { KB_MCP_NAME, kbEndpointEntries, kbMcpTools, readableKnowledgeBases } from "@/lib/mcp/kb-endpoint";
import { systemMcpToolCount } from "@/lib/mcp/system/access";
import { mcpErrorCode } from "@/lib/mcp/errors";
import { SERVER_SLUG_FALLBACK, SYSTEM_ENTRY_NAME, uniqueSlugs } from "@/lib/mcp/server-slug";
import { chainOf } from "@/lib/mcp/resolve";
import { bindServerTools } from "@/lib/mcp/tool-names";
import { createExecutor, loadMcpServers, rememberRecordConnection } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import type { JsonMap, Principal } from "@/types/gateway";
import type {
  McpBoundTool,
  McpEffectiveServer,
  McpEndpointEntry,
  McpEndpointInstanceEntry,
  McpEndpointList,
  McpInstanceConnection,
  McpEndpointScope,
  McpServerRecord,
  McpToolOutcome,
} from "@/types/mcp";

export { carriesStructuredContent };

export const HUB_MCP_VERSION = "1.0.0";

type Catalog = {
  servers: McpEffectiveServer[];
  records: Map<string, McpServerRecord>;
  connections: Map<string, McpInstanceConnection[]>;
  slugs: Map<string, string>;
};

type CatalogLoader = () => Promise<Catalog>;

function boundCard(tool: McpBoundTool): JsonMap {
  return toolCard(tool.name, tool.tool);
}

function catalogOf(
  servers: McpEffectiveServer[],
  records: Map<string, McpServerRecord>,
  connections: Map<string, McpInstanceConnection[]>,
): Catalog {
  return {
    servers,
    records,
    connections,
    slugs: uniqueSlugs(
      servers.map((server) => ({ id: server.serverId, name: server.serverName })),
      [KB_MCP_NAME, SYSTEM_ENTRY_NAME],
    ),
  };
}

function catalogLoader(principal: Principal): CatalogLoader {
  let pending: Promise<Catalog> | null = null;
  return () => {
    pending ??= loadMcpServers(chainOf(principal)).then(({ servers, records, connections }) => catalogOf(servers, records, connections));
    return pending;
  };
}

export function endpointConnections(
  connections: readonly McpInstanceConnection[] | undefined,
  scope: McpEndpointScope,
): McpInstanceConnection[] {
  if (scope.kind !== "server" || !connections) return [];
  if (!scope.instance) return [...connections];
  const pinned = connections.find((item) => item.slug === scope.instance);
  return pinned ? [pinned] : [];
}

function connectionsOf(catalog: Catalog, scope: McpEndpointScope): McpInstanceConnection[] {
  return scope.kind === "server" ? endpointConnections(catalog.connections.get(scope.serverId), scope) : [];
}

function scopedTools(catalog: Catalog, scope: McpEndpointScope): McpBoundTool[] {
  if (scope.kind !== "server") return [];
  const server = catalog.servers.find((item) => item.serverId === scope.serverId);
  const connections = connectionsOf(catalog, scope);
  return server && connections.length ? instanceBoundTools(bindServerTools(server), () => connections) : [];
}

async function descriptions(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await db.orm.public.McpServer.where((server) => server.id.in(ids))
    .select("id", "description")
    .all();
  return new Map(rows.map((row) => [row.id, row.description.trim()]));
}

async function scopeInstructions(scope: McpEndpointScope): Promise<string> {
  if (scope.kind !== "server") return "";
  return (await descriptions([scope.serverId])).get(scope.serverId) ?? "";
}

function readsServer(server: McpEffectiveServer): boolean {
  return server.level !== undefined && server.level !== "none";
}

async function serverFeatures(principal: Principal, catalog: Catalog, scope: McpEndpointScope): Promise<McpEndpointFeatures> {
  if (scope.kind !== "server") return {};
  const server = catalog.servers.find((item) => item.serverId === scope.serverId);
  const connections = connectionsOf(catalog, scope);
  const record = connections.length === 1 ? connections[0]!.record : undefined;
  if (!server || !record || !readsServer(server)) return {};
  if (record.kind === "knowledge") return kbFeatures(record.knowledge, principal);
  if (record.kind !== "remote") return {};
  return upstreamFeatures(record, await upstreamCapabilities(record));
}

function toolResult(outcome: McpToolOutcome, record: McpServerRecord | undefined, protocolVersion: string): JsonMap {
  const structured = outcome.structured && carriesStructuredContent(protocolVersion) ? { structuredContent: outcome.structured } : {};
  const content = record?.kind === "remote" && outcome.content?.length ? outcome.content : [{ type: "text", text: outcome.text }];
  const result = { content, ...structured, isError: outcome.isError };
  return record?.kind === "remote" ? scrubRecordSecrets(record, result) : result;
}

function upstreamOptions(record: McpServerRecord | undefined, context?: McpCallContext) {
  if (!record || record.kind !== "remote") return {};
  const capabilities = upstreamCapabilitiesFor(record, context);
  return { capabilities, ...(context?.elicitation === "inline" ? { timeoutMs: UPSTREAM_ELICITING_TIMEOUT_MS } : {}) };
}

function endpointTools(principal: Principal, load: CatalogLoader, scope: McpEndpointScope, info: McpServerInfo): McpEndpointTools {
  let features: Promise<McpEndpointFeatures> | null = null;
  return {
    info,
    features() {
      features ??= load().then((catalog) => serverFeatures(principal, catalog, scope));
      return features;
    },
    async instructions() {
      return scopeInstructions(scope);
    },
    async list() {
      return scopedTools(await load(), scope).map(boundCard);
    },
    async call(name, args, signal, protocolVersion = "", context) {
      const catalog = await load();
      const bound = scopedTools(catalog, scope).find((tool) => tool.name === name);
      if (!bound) throw new McpEndpointError(INVALID_PARAMS, `Unknown tool: ${name}`);
      const connections = connectionsOf(catalog, scope);
      const picked = pickInstance(connections, args, bound.instanceArg);
      if (!picked.ok) return { content: [{ type: "text", text: picked.message }], isError: true };
      const record = picked.instance.record;
      const executor = createExecutor(
        new Map([[bound.serverId, record]]),
        guardedFetch,
        rememberRecordConnection,
        principal,
        upstreamOptions(record, context),
        new Map([[bound.serverId, connections]]),
      );
      const started = Date.now();
      const trace = { serverId: bound.serverId, instance: picked.instance.slug, tool: bound.tool.name, scope: scope.kind };
      try {
        const outcome = await executor.call(
          bound,
          args,
          AbortSignal.any([signal, AbortSignal.timeout(executor.timeoutMs(bound))]),
          record?.kind === "remote" ? relayHooks(context) : undefined,
        );
        logger.info("mcp.tool_call", { ...trace, ms: Date.now() - started, ok: !outcome.isError });
        return toolResult(outcome, record, protocolVersion);
      } catch (err) {
        if (isInputRequired(err)) throw err;
        const code = mcpErrorCode(err);
        logger.warn("mcp.tool_call", { ...trace, ms: Date.now() - started, ok: false, code });
        return { content: [{ type: "text", text: `The tool call failed (${code}).` }], isError: true };
      } finally {
        await executor.close();
      }
    },
  };
}

export async function scopedMcpTools(principal: Principal, scope: McpEndpointScope): Promise<McpEndpointTools | null> {
  if (scope.kind === "kb") return kbMcpTools(principal, scope);
  if (scope.kind === "system") return null;
  const load = catalogLoader(principal);
  const catalog = await load();
  const server = catalog.servers.find((item) => item.serverId === scope.serverId);
  const connections = connectionsOf(catalog, scope);
  if (!server || !connections.length) return null;
  const name = catalog.slugs.get(server.serverId) ?? SERVER_SLUG_FALLBACK;
  const title = scope.instance ? `${server.serverName} (${connections[0]!.name})` : server.serverName;
  return endpointTools(principal, load, scope, { name, title, version: HUB_MCP_VERSION });
}

function instanceEntries(serverId: string, connections: readonly McpInstanceConnection[]): { instances?: McpEndpointInstanceEntry[] } {
  if (connections.length < 2) return {};
  return {
    instances: connections.map((item) => ({
      slug: item.slug,
      name: item.name,
      scope: item.scope,
      path: mcpInstanceEndpointPath(serverId, item.slug),
    })),
  };
}

function endpointEntries(catalog: Catalog, texts: Map<string, string>): McpEndpointEntry[] {
  return catalog.servers
    .map((server): McpEndpointEntry => {
      const scope: McpEndpointScope = { kind: "server", serverId: server.serverId };
      return {
        id: server.serverId,
        name: catalog.slugs.get(server.serverId) ?? SERVER_SLUG_FALLBACK,
        title: server.serverName,
        description: texts.get(server.serverId) ?? "",
        tools: scopedTools(catalog, scope).length,
        path: mcpEndpointPath(scope),
        ...instanceEntries(server.serverId, catalog.connections.get(server.serverId) ?? []),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function systemEntry(tools: number): McpEndpointEntry {
  return {
    id: SYSTEM_ENTRY_NAME,
    name: SYSTEM_ENTRY_NAME,
    title: "LLM Hub",
    description: "Usage, catalog, and administration of this LLM Hub within the token's permissions.",
    tools,
    path: MCP_SYSTEM_PATH,
  };
}

export async function listMcpEndpoints(principal: Principal): Promise<McpEndpointList> {
  const [catalog, stores, systemTools] = await Promise.all([
    catalogLoader(principal)(),
    readableKnowledgeBases(principal),
    systemMcpToolCount(principal),
  ]);
  const texts = await descriptions(catalog.servers.map((server) => server.serverId));
  const servers = endpointEntries(catalog, texts);
  const knowledge = kbEndpointEntries(stores, [...servers.map((entry) => entry.name), SYSTEM_ENTRY_NAME]);
  return { object: "list", data: [...servers, ...knowledge, ...(systemTools ? [systemEntry(systemTools)] : [])] };
}
