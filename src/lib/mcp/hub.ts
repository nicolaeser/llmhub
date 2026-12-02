import "server-only";
import prisma from "@/lib/db/prisma";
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
import { mcpEndpointPath, MCP_SYSTEM_PATH } from "@/lib/mcp/endpoint-paths";
import { KB_MCP_NAME, kbEndpointEntries, kbMcpTools, readableKnowledgeBases } from "@/lib/mcp/kb-endpoint";
import { systemMcpToolCount } from "@/lib/mcp/system/access";
import { mcpErrorCode } from "@/lib/mcp/errors";
import { SERVER_SLUG_FALLBACK, SYSTEM_ENTRY_NAME, uniqueSlugs } from "@/lib/mcp/server-slug";
import { chainOf } from "@/lib/mcp/resolve";
import { bindServerTools } from "@/lib/mcp/tool-names";
import { createExecutor, loadMcpServers, rememberConnection } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import type { JsonMap, Principal } from "@/types/gateway";
import type {
  McpBoundTool,
  McpEffectiveServer,
  McpEndpointEntry,
  McpEndpointList,
  McpEndpointScope,
  McpServerRecord,
  McpToolOutcome,
} from "@/types/mcp";

export { carriesStructuredContent };

export const HUB_MCP_VERSION = "1.0.0";

type Catalog = {
  servers: McpEffectiveServer[];
  records: Map<string, McpServerRecord>;
  slugs: Map<string, string>;
};

type CatalogLoader = () => Promise<Catalog>;

function boundCard(tool: McpBoundTool): JsonMap {
  return toolCard(tool.name, tool.tool);
}

function catalogOf(servers: McpEffectiveServer[], records: Map<string, McpServerRecord>): Catalog {
  return {
    servers,
    records,
    slugs: uniqueSlugs(
      servers.map((server) => ({ id: server.serverId, name: server.serverName })),
      [KB_MCP_NAME, SYSTEM_ENTRY_NAME],
    ),
  };
}

function catalogLoader(principal: Principal): CatalogLoader {
  let pending: Promise<Catalog> | null = null;
  return () => {
    pending ??= loadMcpServers(chainOf(principal)).then(({ servers, records }) => catalogOf(servers, records));
    return pending;
  };
}

function scopedTools(catalog: Catalog, scope: McpEndpointScope): McpBoundTool[] {
  if (scope.kind !== "server") return [];
  const server = catalog.servers.find((item) => item.serverId === scope.serverId);
  return server ? bindServerTools(server) : [];
}

async function descriptions(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await prisma.mcpServer.findMany({ where: { id: { in: ids } }, select: { id: true, description: true } });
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
  const record = catalog.records.get(scope.serverId);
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
      const record = catalog.records.get(bound.serverId);
      const executor = createExecutor(catalog.records, guardedFetch, rememberConnection, principal, upstreamOptions(record, context));
      const started = Date.now();
      const trace = { serverId: bound.serverId, tool: bound.tool.name, scope: scope.kind };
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
  if (!server) return null;
  const name = catalog.slugs.get(server.serverId) ?? SERVER_SLUG_FALLBACK;
  return endpointTools(principal, load, scope, { name, title: server.serverName, version: HUB_MCP_VERSION });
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
