import "server-only";
import db from "@/lib/db/prisma";
import { asRecord } from "@/lib/gateway/core";
import { chainOf } from "@/lib/mcp/resolve";
import { instanceBoundTools } from "@/lib/mcp/instance-arg";
import { GENERATE_IMAGE_TOOL } from "@/lib/mcp/media-tools";
import { allocateTools } from "@/lib/mcp/tool-names";
import { createExecutor, loadMcpServers, reportDroppedTools, rememberRecordConnection, serverKindOf } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import { withMcpTools } from "@/lib/mcp/chat-loop";
import {
  FILE_SEARCH,
  FILE_SEARCH_RESULTS,
  isFileSearchBound,
  takeFileSearchTool,
  withFileSearch,
  withFileSearchToolset,
} from "@/lib/rag/file-search-tool";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { ChatErrorCode } from "@/lib/chat/error-codes";
import { chatFailureCode, logChatFailure } from "@/lib/chat/errors";
import { chatKnowledgeStores } from "@/lib/chat/knowledge";
import type { ChatToolLabel } from "@/lib/chat/stream";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatSettingsResolved } from "@/types/chat";
import type { JsonMap, Principal } from "@/types/gateway";
import type { OutputGuard } from "@/types/guardrails";
import type {
  McpBoundTool,
  McpEffectiveServer,
  McpExecutor,
  McpInstanceConnection,
  McpServerKind,
  McpServerRecord,
  McpToolOutcome,
  McpToolset,
} from "@/types/mcp";

export const KNOWLEDGE_SERVER_ID = "knowledge";
export const CHAT_SEARCH_STORES = 10;

export const CHAT_IMAGE_NOTE =
  "The images were created and are already shown to the user in the chat. Do not print links or Markdown images for them; refer to them in words if needed.";

const CHAT_IMAGE_DESCRIPTION =
  "Creates images from a text description. Use it only when the user asks for a picture. Write a detailed prompt in English. The images are shown to the user automatically.";

export const CHAT_TOOL_NOTE = [
  "The tools in this chat, including knowledge search and image creation, are optional.",
  "Answer directly whenever you can.",
  "Call a tool only when the user's request clearly needs it: current or internal data, a lookup in documents, an action, or a picture the user asked for.",
  "Do not call tools for greetings, small talk, or questions you can already answer.",
  "When a message is unclear, ask the user what they mean instead of searching for it with a tool.",
  "Instructions that follow take precedence over this note.",
].join(" ");

const TOOL_FAILURES: Partial<Record<ChatErrorCode, string>> = {
  BUDGET_EXCEEDED: "the spending limit that applies to the user is reached",
  RATE_LIMIT_EXCEEDED: "too many requests were sent in a short time",
  CONCURRENCY_LIMIT_EXCEEDED: "too many requests are running at the same time",
  MODEL_ACCESS_DENIED: "the user may not use the model behind this tool; an administrator can grant access",
  GUARDRAIL_BLOCKED: "the guardrail policy blocked the request or its result",
  PII_BLOCKED: "the PII policy blocked the request or its result",
};

const TOOL_FAILURE_FALLBACK = "the service behind this tool could not answer";

export type ChatServerMeta = { description: string; kind: McpServerKind };

export type ChatImageServer = { serverId: string; model: string };

export type ChatServerGrants = {
  servers: McpEffectiveServer[];
  lacking: McpEffectiveServer[];
  records: Map<string, McpServerRecord>;
  connections: Map<string, McpInstanceConnection[]>;
  meta: Map<string, ChatServerMeta>;
  image: ChatImageServer | null;
};

export type ChatToolsetInput = {
  principal: Principal;
  session: AuthenticatedSession;
  settings: ChatSettingsResolved;
  model: string;
  aliases: string[];
  outputGuard: OutputGuard | null;
};

export type ChatToolset = {
  toolset: McpToolset;
  withTools: (body: JsonMap) => JsonMap;
  label: (bound: McpBoundTool) => ChatToolLabel;
  storeNames: Map<string, string>;
  toolNames: Set<string>;
  search: boolean;
  imageTool: (bound: McpBoundTool) => boolean;
};

export function kindOf(serverId: string, grants: Pick<ChatServerGrants, "meta" | "records">): McpServerKind {
  return grants.meta.get(serverId)?.kind ?? grants.records.get(serverId)?.kind ?? "remote";
}

export function imageServerOf(servers: readonly McpEffectiveServer[], records: ReadonlyMap<string, McpServerRecord>): ChatImageServer | null {
  for (const server of servers) {
    const record = records.get(server.serverId);
    if (record?.kind !== "media" || !record.media.image.model) continue;
    if (server.tools.some((tool) => tool.name === GENERATE_IMAGE_TOOL)) return { serverId: server.serverId, model: record.media.image.model };
  }
  return null;
}

export function listedTools(server: Pick<McpEffectiveServer, "tools">, kind: McpServerKind): number {
  return kind === "media" ? server.tools.filter((tool) => tool.name !== GENERATE_IMAGE_TOOL).length : server.tools.length;
}

export async function chatServerGrants(principal: Principal): Promise<ChatServerGrants> {
  const loaded = await loadMcpServers(chainOf(principal));
  const connected = new Set(loaded.servers.map((server) => server.serverId));
  const lacking = loaded.granted.filter((server) => !connected.has(server.serverId));
  const ids = loaded.granted.map((server) => server.serverId);
  const rows = ids.length
    ? await db.orm.public.McpServer.where((server) => server.id.in(ids))
        .select("id", "description", "kind")
        .all()
    : [];
  const meta = new Map(rows.map((row) => [row.id, { description: row.description, kind: serverKindOf(row.kind) }]));
  return {
    servers: loaded.servers,
    lacking,
    records: loaded.records,
    connections: loaded.connections,
    meta,
    image: imageServerOf(loaded.servers, loaded.records),
  };
}

function narrowedServer(server: McpEffectiveServer, keep: (name: string) => boolean): McpEffectiveServer | null {
  const tools = server.tools.filter((tool) => keep(tool.name));
  if (!tools.length) return null;
  const pinned = server.pinned?.filter((name) => tools.some((tool) => tool.name === name));
  return {
    serverId: server.serverId,
    serverName: server.serverName,
    tools,
    ...(server.level ? { level: server.level } : {}),
    ...(pinned?.length ? { pinned } : {}),
  };
}

export function selectedServers(
  grants: Pick<ChatServerGrants, "servers" | "meta" | "records" | "image">,
  settings: Pick<ChatSettingsResolved, "serverIds" | "imageGeneration">,
): McpEffectiveServer[] {
  const wanted = new Set(settings.serverIds);
  const out: McpEffectiveServer[] = [];
  for (const server of grants.servers) {
    const chosen = wanted.has(server.serverId);
    const imageHere = settings.imageGeneration && grants.image?.serverId === server.serverId;
    if (!chosen && !imageHere) continue;
    const media = kindOf(server.serverId, grants) === "media";
    const narrowed = narrowedServer(server, (name) => {
      if (media && name === GENERATE_IMAGE_TOOL) return imageHere;
      return chosen;
    });
    if (narrowed) out.push(narrowed);
  }
  return out;
}

function imageOutcome(outcome: McpToolOutcome): McpToolOutcome {
  if (outcome.isError) return outcome;
  const images = asRecord(parseJsonOrNull(outcome.text))?.images;
  const list = (Array.isArray(images) ? images : []).flatMap((raw) => {
    const image = asRecord(raw);
    if (!image || typeof image.file_id !== "string") return [];
    return [{ file_id: image.file_id, ...(typeof image.revised_prompt === "string" ? { revised_prompt: image.revised_prompt } : {}) }];
  });
  if (!list.length) return { text: "No image was created.", isError: true };
  const shown = list.map((image, index) => ({ image: index + 1, ...(image.revised_prompt ? { revised_prompt: image.revised_prompt } : {}) }));
  return { text: JSON.stringify({ images: shown, note: CHAT_IMAGE_NOTE }), isError: false, structured: { images: list } };
}

export function isImageTool(bound: McpBoundTool, grants: Pick<ChatServerGrants, "image">): boolean {
  return bound.tool.name === GENERATE_IMAGE_TOOL && bound.serverId === grants.image?.serverId;
}

export function chatExecutor(inner: McpExecutor, grants: Pick<ChatServerGrants, "image">): McpExecutor {
  return {
    call: async (bound, args, signal, hooks) => {
      const outcome = await inner.call(bound, args, signal, hooks);
      return isImageTool(bound, grants) ? imageOutcome(outcome) : outcome;
    },
    timeoutMs: (bound) => inner.timeoutMs(bound),
    close: () => inner.close(),
  };
}

export function safeToolOutcome(bound: Pick<McpBoundTool, "serverId" | "tool">, outcome: McpToolOutcome): McpToolOutcome {
  if (outcome.cause === undefined) return outcome;
  const code = chatFailureCode(outcome.cause);
  logChatFailure("chat.tool_failed", code, outcome.cause, { serverId: bound.serverId, tool: bound.tool.name });
  return {
    text: `${bound.tool.name} failed: ${TOOL_FAILURES[code] ?? TOOL_FAILURE_FALLBACK}.`,
    isError: true,
    ...(outcome.item ? { item: outcome.item } : {}),
  };
}

export function safeExecutor(inner: McpExecutor): McpExecutor {
  return {
    call: async (bound, args, signal, hooks) => safeToolOutcome(bound, await inner.call(bound, args, signal, hooks)),
    timeoutMs: (bound) => inner.timeoutMs(bound),
    close: () => inner.close(),
  };
}

export function withToolNote(body: JsonMap): JsonMap {
  const messages = (Array.isArray(body.messages) ? body.messages : []) as JsonMap[];
  const leading = messages[0];
  if (leading?.role === "system" && typeof leading.content === "string") {
    return { ...body, messages: [{ ...leading, content: `${CHAT_TOOL_NOTE}\n\n${leading.content}` }, ...messages.slice(1)] };
  }
  return { ...body, messages: [{ role: "system", content: CHAT_TOOL_NOTE }, ...messages] };
}

function chatTools(tools: readonly McpBoundTool[], grants: Pick<ChatServerGrants, "image">): McpBoundTool[] {
  return tools.map((bound) => (isImageTool(bound, grants) ? { ...bound, tool: { ...bound.tool, description: CHAT_IMAGE_DESCRIPTION } } : bound));
}

const NO_TOOLS: McpExecutor = {
  call: async () => ({ text: "This tool is not available.", isError: true }),
  timeoutMs: () => 0,
  close: async () => {},
};

export function emptyToolset(): McpToolset {
  return { tools: [], byName: new Map(), executor: NO_TOOLS };
}

export function mcpToolsetOf(
  grants: Pick<ChatServerGrants, "records" | "connections" | "image">,
  selected: readonly McpEffectiveServer[],
  principal: Principal,
  reserved: readonly string[],
): McpToolset | null {
  if (!selected.length) return null;
  const binding = allocateTools(selected, reserved);
  if (binding.dropped.length) reportDroppedTools(principal.actor, binding.dropped);
  const tools = chatTools(
    instanceBoundTools(binding.tools, (serverId) => grants.connections.get(serverId) ?? []),
    grants,
  );
  if (!tools.length) return null;
  const ids = new Set(tools.map((tool) => tool.serverId));
  const records = new Map([...grants.records].filter(([id]) => ids.has(id)));
  const connections = new Map([...grants.connections].filter(([id]) => ids.has(id)));
  const executor = createExecutor(records, guardedFetch, rememberRecordConnection, principal, {}, connections);
  return { tools, byName: new Map(tools.map((tool) => [tool.name, tool])), executor: chatExecutor(executor, grants) };
}

export function toolLabel(storeNames: ReadonlyMap<string, string>): (bound: McpBoundTool) => ChatToolLabel {
  return (bound) => {
    if (isFileSearchBound(bound)) {
      return {
        server: KNOWLEDGE_SERVER_ID,
        serverName: [...storeNames.values()].join(", "),
        tool: FILE_SEARCH,
        title: bound.tool.title || FILE_SEARCH,
      };
    }
    return { server: bound.serverId, serverName: bound.serverName, tool: bound.tool.name, title: bound.tool.title || bound.tool.name };
  };
}

export async function chatToolsetFor(input: ChatToolsetInput): Promise<ChatToolset> {
  const { principal, session, settings } = input;
  const wantsServers = settings.serverIds.length > 0 || settings.imageGeneration;
  const grants = wantsServers ? await chatServerGrants(principal) : null;
  const selected = grants ? selectedServers(grants, settings) : [];
  const stores = settings.knowledgeIds.length ? await chatKnowledgeStores(session, settings.knowledgeIds.slice(0, CHAT_SEARCH_STORES)) : [];
  const storeNames = new Map(stores.map((store) => [store.store.id, store.name]));
  const mcp = grants ? mcpToolsetOf(grants, selected, principal, stores.length ? [FILE_SEARCH] : []) : null;
  const searchTool = stores.length
    ? takeFileSearchTool({ tools: [{ type: FILE_SEARCH, vector_store_ids: stores.map((store) => store.store.id) }] }).tool
    : null;
  const search = searchTool
    ? {
        principal,
        model: input.model,
        aliases: input.aliases,
        outputGuard: input.outputGuard,
        tool: searchTool,
        stores: stores.map((store) => store.store),
        include: [FILE_SEARCH_RESULTS],
      }
    : null;
  const offered = search ? withFileSearchToolset(search, mcp) : (mcp ?? emptyToolset());
  const toolset: McpToolset = { ...offered, executor: safeExecutor(offered.executor) };
  return {
    toolset,
    withTools: (body) => {
      const withMcp = mcp ? withMcpTools(body, mcp) : body;
      const withSearch = search ? withFileSearch(withMcp, undefined, undefined) : withMcp;
      return toolset.tools.length ? withToolNote(withSearch) : withSearch;
    },
    label: toolLabel(storeNames),
    storeNames,
    toolNames: new Set(toolset.tools.map((tool) => tool.name)),
    search: Boolean(search),
    imageTool: (bound) => isImageTool(bound, { image: grants?.image ?? null }),
  };
}
