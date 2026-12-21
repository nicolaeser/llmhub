import "server-only";
import db from "@/lib/db/prisma";
import { GateError } from "@/lib/gateway/errors";
import { mcpOnlyKind } from "@/lib/keys/kind";
import { logger } from "@/lib/logging/logger";
import {
  carriesStructuredContent,
  INVALID_PARAMS,
  McpEndpointError,
  toolCard,
  type McpEndpointTools,
  type McpServerInfo,
} from "@/lib/mcp/endpoint";
import { mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { kbFeatures } from "@/lib/mcp/kb-resources";
import { callKnowledge, KNOWLEDGE_TOOL_TIMEOUT_MS, knowledgeStoresFor, knowledgeToolSpecs } from "@/lib/mcp/knowledge-tools";
import { KB_ENTRY_NAME, kbServerName, uniqueSlugs } from "@/lib/mcp/server-slug";
import { assertKnowledgeEnabled } from "@/lib/rag/access";
import { ownerReadableStores, scopeOf, storeIn } from "@/lib/rag/scope";
import { DEFAULT_KNOWLEDGE_RESULTS, MAX_KNOWLEDGE_SERVER_STORES } from "@/schemas/mcp";
import type { JsonMap, Principal } from "@/types/gateway";
import type { McpEndpointEntry, McpGrantableKnowledgeBase, McpKnowledgeSpec } from "@/types/mcp";
import type { VectorStoreOwner, VectorStoreRow } from "@/types/rag";

const KB_MCP_VERSION = "1.0.0";
export const KB_MCP_NAME = KB_ENTRY_NAME;
export const KB_MCP_INFO: McpServerInfo = { name: KB_MCP_NAME, title: "Knowledge bases", version: KB_MCP_VERSION };
export const NO_KB_INSTRUCTIONS =
  "This token reaches no knowledge base. Knowledge bases must be enabled for the company and readable by the key's project, person, or owner; MCP access tokens and OAuth sign-ins also need the knowledge base picked when they are created.";

const MAX_INSTRUCTION_BASES = 50;
const MAX_DESCRIPTION_CHARS = 500;

type KbScope = { storeId?: string };

const KB_SPEC_BASE = { maxResults: DEFAULT_KNOWLEDGE_RESULTS, allowRead: true };

export const KB_TOOL_COUNT = knowledgeToolSpecs({ storeIds: "all", ...KB_SPEC_BASE }).length;

function kbStoreWhitelist(principal: Principal): readonly string[] | null {
  const key = principal.key;
  return key && mcpOnlyKind(key.kind) ? key.knowledge_store_ids : null;
}

function kbSpec(principal: Principal, scope: KbScope): McpKnowledgeSpec {
  const whitelist = kbStoreWhitelist(principal);
  if (scope.storeId) return { storeIds: !whitelist || whitelist.includes(scope.storeId) ? [scope.storeId] : [], ...KB_SPEC_BASE };
  return { storeIds: whitelist ? [...whitelist] : "all", ...KB_SPEC_BASE };
}

async function knowledgeOpen(orgId: string | null): Promise<boolean> {
  try {
    await assertKnowledgeEnabled(orgId);
    return true;
  } catch (err) {
    if (err instanceof GateError) return false;
    throw err;
  }
}

export async function readableKnowledgeBases(principal: Principal, scope: KbScope = {}): Promise<VectorStoreRow[]> {
  if (!(await knowledgeOpen(principal.orgId || null))) return [];
  return knowledgeStoresFor(kbSpec(principal, scope), principal, scope.storeId ? [scope.storeId] : []);
}

function clipped(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function instructionsOf(stores: VectorStoreRow[], single: boolean): string {
  if (!stores.length) return NO_KB_INSTRUCTIONS;
  if (single) return clipped(stores[0]!.description, MAX_DESCRIPTION_CHARS);
  const lines = stores.slice(0, MAX_INSTRUCTION_BASES).map((store) => {
    const text = clipped(store.description, MAX_DESCRIPTION_CHARS);
    return `- ${store.name || store.id} (id ${store.id})${text ? `: ${text}` : ""}`;
  });
  return ["Knowledge bases you can search:", ...lines].join("\n");
}

function infoOf(store: VectorStoreRow | null): McpServerInfo {
  if (!store) return KB_MCP_INFO;
  return { name: kbServerName(store.name), title: store.name || store.id, version: KB_MCP_VERSION };
}

export async function kbMcpTools(principal: Principal, scope: KbScope): Promise<McpEndpointTools | null> {
  let pending: Promise<VectorStoreRow[]> | null = null;
  const load = () => (pending ??= readableKnowledgeBases(principal, scope));
  const single = scope.storeId ? ((await load())[0] ?? null) : null;
  if (scope.storeId && !single) return null;
  const spec = kbSpec(principal, scope);
  const tools = knowledgeToolSpecs(spec);
  const features = kbFeatures(spec, principal);
  return {
    info: infoOf(single),
    async features() {
      return (await load()).length ? features : {};
    },
    async instructions() {
      return instructionsOf(await load(), Boolean(single));
    },
    async list() {
      return (await load()).length ? tools.map((tool) => toolCard(tool.name, tool)) : [];
    },
    async call(name, args, signal, protocolVersion = "") {
      if (!(await load()).length || !tools.some((tool) => tool.name === name)) {
        throw new McpEndpointError(INVALID_PARAMS, `Unknown tool: ${name}`);
      }
      const started = Date.now();
      const outcome = await callKnowledge(
        spec,
        name,
        args,
        principal,
        AbortSignal.any([signal, AbortSignal.timeout(KNOWLEDGE_TOOL_TIMEOUT_MS)]),
      );
      logger.info("mcp.tool_call", { scope: "kb", tool: name, ms: Date.now() - started, ok: !outcome.isError });
      const structured: JsonMap =
        outcome.structured && carriesStructuredContent(protocolVersion) ? { structuredContent: outcome.structured } : {};
      return { content: [{ type: "text", text: outcome.text }], ...structured, isError: outcome.isError };
    },
  };
}

export function kbEndpointEntries(stores: VectorStoreRow[], reserved: Iterable<string> = []): McpEndpointEntry[] {
  if (!stores.length) return [];
  const slugs = uniqueSlugs(
    stores.map((store) => ({ id: store.id, name: kbServerName(store.name) })),
    [KB_MCP_NAME, ...reserved],
  );
  const entries = stores.map((store): McpEndpointEntry => ({
    id: store.id,
    name: slugs.get(store.id) ?? kbServerName(store.name),
    title: store.name || store.id,
    description: clipped(store.description, MAX_DESCRIPTION_CHARS),
    tools: KB_TOOL_COUNT,
    path: mcpEndpointPath({ kind: "kb", storeId: store.id }),
  }));
  entries.push({
    id: KB_MCP_NAME,
    name: KB_MCP_NAME,
    title: KB_MCP_INFO.title ?? KB_MCP_NAME,
    description: stores.map((store) => store.name || store.id).join(", "),
    tools: KB_TOOL_COUNT,
    path: mcpEndpointPath({ kind: "kb" }),
  });
  return entries;
}

export const MAX_TOKEN_KNOWLEDGE_BASES = MAX_KNOWLEDGE_SERVER_STORES;

const GRANTABLE_LIMIT = 500;

export async function grantableKnowledgeBases(owner: VectorStoreOwner, now = new Date()): Promise<McpGrantableKnowledgeBase[]> {
  if (!(await knowledgeOpen(owner.orgId))) return [];
  const rows = await db.orm.public.VectorStore.where((store, { fns }) =>
    fns.and(storeIn(fns, store, ownerReadableStores(owner)), fns.or(store.expiresAt.isNull(), store.expiresAt.gt(now))),
  )
    .select("id", "name", "description", "orgId", "projectId", "memberId", "userId")
    .orderBy([(store) => store.name.asc(), (store) => store.id.asc()])
    .limit(GRANTABLE_LIMIT)
    .all();
  return rows
    .filter((row) => (row.orgId ?? null) === owner.orgId)
    .map((row) => ({ id: row.id, name: row.name, description: clipped(row.description, MAX_DESCRIPTION_CHARS), scope: scopeOf(row) }));
}
