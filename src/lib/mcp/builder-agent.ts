import "server-only";
import { GateError } from "@/lib/gateway/errors";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { basePathOf, normalizeBaseUrl } from "@/lib/mcp/base-url";
import { isBudgetError } from "@/lib/mcp/build-budget";
import { OPERATION_CONTEXT_CHARS, operationKeyOf, toolKey } from "@/lib/mcp/docs-inventory";
import { extractJson, mergeTools, normalizeTool, readDraft, templateAllows } from "@/lib/mcp/hosted";
import { parseJsonOrNull } from "@/lib/utils/json";
import { MCP_HTTP_METHODS } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBuilderComplete, McpBuilderTemplate, McpBuilderTurn, McpDocsPage, McpDraftServer, McpToolCall } from "@/types/mcp";
import type {
  McpCoverageRun,
  McpCoverageState,
  McpDiscoveredOperation,
  McpDocsLibrary,
  McpOperation,
  McpOperationReason,
} from "@/types/mcp-build";

export const DRAFT_TIME_MS = 270_000;
export const BATCH_OPERATIONS = 12;
export const RETRY_BATCH_OPERATIONS = 3;
export const BATCH_CONTEXT_CHARS = 60_000;
export const MAX_OPERATION_ATTEMPTS = 3;
export const MAX_AGENT_STEPS = 6;
export const MAX_AGENT_CHARS = 200_000;
export const MAX_TOOL_CALLS_PER_STEP = 8;
export const READ_PAGE_CHARS = 30_000;
export const LIST_PAGE_SIZE = 100;
export const SEARCH_RESULTS = 8;
export const DISCOVER_BATCH_CHARS = 60_000;
export const DISCOVER_PAGE_CHARS = 20_000;

const MAX_REASON = 300;
const FATAL_STATUSES = new Set([400, 401, 403, 404, 413, 415, 422]);

const RULES = `- action is read for safe reads, write for creates and updates, delete for deletes and irreversible changes.
- path is relative to baseUrl, starts with /, and has no query string. Path parameters use {name}; that name is a string property in inputSchema.
- Query and body fields are properties of inputSchema. For POST, PUT, and PATCH, list the query string fields in query.
- Keep each description to one sentence and each inputSchema to the fields the call takes.
- authType is none, bearer, basic, header, or query. authHeader is the header name when authType is header, the query parameter name when authType is query, and empty otherwise. Do not invent secrets or user names.
- internal is true only when the base URL is http or on a private network.`;

export const BATCH_SYSTEM = `You turn API documentation into MCP tools for one MCP server, one batch of operations at a time.
Return one JSON object and nothing else. No markdown.
Shape, with the server fields before tools:
{"name":"short name","description":"what the API does","baseUrl":"https://api.example.com","internal":false,"authType":"none","authHeader":"","notes":"assumptions","tools":[{"operation":"op1","name":"list_pets","title":"List pets","description":"what the call does","action":"read","method":"GET","path":"/pets","query":[],"inputSchema":{"type":"object","properties":{"limit":{"type":"integer","description":"page size"}},"required":[]}}],"skipped":[{"operation":"op2","reason":"why it is not a tool"}]}
Rules:
- The request lists operations. Each has an id, a method, a path, and the documentation section it was found in. Return exactly one entry for every listed operation: a tool whose "operation" is that id, or an entry in "skipped" with a short reason.
- Skip an operation only when the operator's request rules it out, or when the documentation shows that it is not an HTTP call a client makes (for example an example of another call, a webhook the API sends, or a removed alias). Never skip because the batch is long.
- Read the method, path, parameters, and body fields from the section. When parameters, bodies, or types are described elsewhere, use search_docs, list_pages, and read_page before you answer. Your final answer is the JSON object, not a tool call.
- When a listed path is a concrete example (for example /nodes/pve1), use the documented path parameters instead.
- The server fields describe the whole API, not this batch.
${RULES}`;

export const SERVER_SYSTEM = `You describe the API behind some documentation as one MCP server.
Return one JSON object and nothing else. No markdown.
Shape: {"name":"short name","description":"what the API does","baseUrl":"https://api.example.com","internal":false,"authType":"none","authHeader":"","notes":"assumptions"}
Use search_docs and read_page to find the base URL and the authentication before you answer.
${RULES}`;

export const DISCOVER_SYSTEM = `You find the HTTP operations an API documentation describes.
Return one JSON object and nothing else. No markdown.
Shape: {"operations":[{"method":"GET","path":"/pets/{id}","title":"Get a pet","page":"address of the page"}]}
Rules:
- List every operation a client can call that the pages describe, including ones described only in prose or tables.
- method is GET, POST, PUT, PATCH, or DELETE. path starts with / and uses {name} for path parameters.
- Return "operations":[] when the pages describe no operation.`;

const SEARCH_DOCS: JsonMap = {
  type: "function",
  function: {
    name: "search_docs",
    description: "Search all crawled documentation pages. Returns the best matching sections with their page addresses.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to search for, for example a resource, field, or type name." },
        limit: { type: "integer", description: `Number of results, at most ${SEARCH_RESULTS * 2}.` },
      },
      required: ["query"],
    },
  },
};

const LIST_PAGES: JsonMap = {
  type: "function",
  function: {
    name: "list_pages",
    description: "List the crawled documentation pages with their addresses and titles, a page at a time.",
    parameters: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Only pages whose address or title contains this text." },
        cursor: { type: "integer", description: "The next cursor from an earlier call." },
      },
    },
  },
};

const READ_PAGE: JsonMap = {
  type: "function",
  function: {
    name: "read_page",
    description: "Read the full text of a crawled documentation page.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Address of the page from search_docs or list_pages." },
        offset: { type: "integer", description: "Character offset to continue a long page." },
      },
      required: ["url"],
    },
  },
};

const FETCH_PAGE: JsonMap = {
  type: "function",
  function: {
    name: "fetch_page",
    description: "Load a documentation page that was not crawled, on the site of one of the documentation links. It uses the sign-in of that link.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full address of the page." },
        offset: { type: "integer", description: "Character offset to continue a long page." },
      },
      required: ["url"],
    },
  },
};

type AgentContext = {
  complete: McpBuilderComplete;
  library: McpDocsLibrary;
  tools: JsonMap[] | null;
  deadline: number;
};

type BatchAnswer = {
  server: McpDraftServer | null;
  tools: { operation: string; tool: HostedTool | null }[];
  skipped: { operation: string; reason: string }[];
};

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function messageText(message: JsonMap): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const text = asMap(part)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("");
}

function callsOf(message: JsonMap): McpToolCall[] {
  const listed = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return listed.flatMap((raw, index) => {
    const call = asMap(raw);
    const fn = asMap(call?.function);
    if (!call || typeof fn?.name !== "string") return [];
    return [
      {
        id: typeof call.id === "string" && call.id ? call.id : `call_${index + 1}`,
        name: fn.name,
        arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    ];
  });
}

export function turnOf(json: unknown, toolsAccepted: boolean): McpBuilderTurn {
  const choices = asMap(json)?.choices;
  const choice = asMap(Array.isArray(choices) ? choices[0] : null);
  const message = asMap(choice?.message) ?? {};
  return { message, text: messageText(message), cut: choice?.finish_reason === "length", calls: callsOf(message), toolsAccepted };
}

export function libraryTools(library: McpDocsLibrary): JsonMap[] | null {
  if (library.fetch) return [SEARCH_DOCS, LIST_PAGES, READ_PAGE, FETCH_PAGE];
  return library.pageCount > 0 ? [SEARCH_DOCS, LIST_PAGES, READ_PAGE] : null;
}

function clipped(text: string, size: number): string {
  return text.length > size ? `${text.slice(0, Math.max(0, size))}\n[truncated]` : text;
}

function pageHead(page: Pick<McpDocsPage, "url" | "title">): string {
  return [page.url ? `Page: ${page.url}` : "", page.title ? `Title: ${page.title}` : ""].filter(Boolean).join("\n");
}

function pageSlice(page: McpDocsPage, offset: number, room: number): string {
  const start = Math.max(0, Math.min(offset, page.text.length));
  const text = page.text.slice(start, start + Math.max(0, Math.min(READ_PAGE_CHARS, room)));
  const next = start + text.length;
  const more = next < page.text.length ? `\n\n[The page continues. Call read_page with offset ${next}.]` : "";
  return `${[pageHead(page), text].filter(Boolean).join("\n\n")}${more}`;
}

async function runTool(ctx: AgentContext, call: McpToolCall, room: number): Promise<string> {
  const args = call.arguments.trim() ? asMap(parseJsonOrNull(call.arguments)) : {};
  if (!args) return "[tool error] Invalid arguments: expected a JSON object.";
  const url = typeof args.url === "string" ? args.url : "";
  const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.floor(args.offset) : 0;
  const { library } = ctx;
  if (call.name === "search_docs") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return "[tool error] Give a query.";
    const limit = typeof args.limit === "number" ? Math.min(SEARCH_RESULTS * 2, Math.max(1, Math.floor(args.limit))) : SEARCH_RESULTS;
    const hits = await library.search(query, limit);
    if (!hits.length) return "No section matches. Try other words or list_pages.";
    const text = hits.map((hit) => `${pageHead(hit)}${hit.section ? `\nSection: ${hit.section}` : ""}\n${hit.text}`).join("\n\n---\n\n");
    return clipped(text, Math.min(READ_PAGE_CHARS, room));
  }
  if (call.name === "list_pages") {
    const filter = typeof args.filter === "string" ? args.filter : "";
    const cursor = typeof args.cursor === "number" && Number.isFinite(args.cursor) ? Math.max(0, Math.floor(args.cursor)) : 0;
    const listed = await library.list(filter, cursor, LIST_PAGE_SIZE);
    if (!listed.pages.length) return "No crawled page matches.";
    const lines = listed.pages.map((page) => `- ${page.url}${page.title ? ` | ${page.title}` : ""}`);
    const more = listed.next !== null ? `\nShowing ${cursor + 1}-${listed.next} of ${listed.total}. Call list_pages with cursor ${listed.next} for more.` : "";
    return clipped(`${lines.join("\n")}${more}`, Math.min(READ_PAGE_CHARS, room));
  }
  if (call.name === "read_page" || call.name === "fetch_page") {
    const page = await library.read(url);
    if (page) return pageSlice(page, offset, room);
    if (call.name === "read_page" || !library.fetch) {
      return "[tool error] This page was not crawled. Use search_docs or list_pages to find crawled pages.";
    }
    const fetched = await library.fetch(url);
    if ("error" in fetched) return `[tool error] ${fetched.error}`;
    return pageSlice(fetched.page, offset, room);
  }
  return "[tool error] Unknown tool.";
}

function assistantStep(turn: McpBuilderTurn): JsonMap {
  return {
    role: "assistant",
    content: typeof turn.message.content === "string" ? turn.message.content : null,
    tool_calls: turn.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })),
  };
}

export function userContent(text: string, attachments: JsonMap[]): string | JsonMap[] {
  return attachments.length ? [{ type: "text", text }, ...attachments] : text;
}

async function runAgent(ctx: AgentContext, system: string, prompt: string, attachments: JsonMap[] = []): Promise<McpBuilderTurn> {
  const messages: JsonMap[] = [
    { role: "system", content: system },
    { role: "user", content: userContent(prompt, attachments) },
  ];
  let room = MAX_AGENT_CHARS - prompt.length;
  for (let step = 1; ; step += 1) {
    const offered = ctx.tools && step < MAX_AGENT_STEPS && room > 0 && Date.now() < ctx.deadline ? ctx.tools : null;
    const turn = await ctx.complete(messages, offered);
    if (offered && !turn.toolsAccepted) ctx.tools = null;
    if (!offered || !turn.toolsAccepted || !turn.calls.length) return turn;
    messages.push(assistantStep(turn));
    for (const [index, call] of turn.calls.entries()) {
      const usable = index < MAX_TOOL_CALLS_PER_STEP && room > 0 && Date.now() < ctx.deadline;
      let result: string;
      try {
        result = usable ? await runTool(ctx, call, room) : "[tool error] Skipped: the tool budget of this batch is used up.";
      } catch (err) {
        logger.warn("mcp.builder_tool_failed", { tool: call.name, ...errorFields(err) });
        result = "[tool error] The documentation could not be read right now.";
      }
      room -= result.length;
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function readBatchAnswer(answer: string, baseUrl: string): BatchAnswer {
  const whole = asMap(extractJson(answer));
  const reading = readDraft(answer);
  const base = reading.server?.baseUrl || baseUrl;
  if (!whole) return { server: reading.server, tools: reading.tools.map((tool) => ({ operation: "", tool })), skipped: [] };
  const rawTools = Array.isArray(whole.tools) ? whole.tools : [];
  const rawSkipped = Array.isArray(whole.skipped) ? whole.skipped : [];
  return {
    server: reading.server,
    tools: rawTools.map((raw) => ({ operation: text(asMap(raw)?.operation), tool: normalizeTool(raw, base) })),
    skipped: rawSkipped.flatMap((raw) => {
      const record = asMap(raw);
      const operation = text(record?.operation);
      return operation ? [{ operation, reason: text(record?.reason).slice(0, MAX_REASON) }] : [];
    }),
  };
}

function methodAction(method: McpOperation["method"]): HostedTool["action"] {
  if (method === "GET") return "read";
  if (method === "DELETE") return "delete";
  return "write";
}

export function templateSkips(template: McpBuilderTemplate, operation: Pick<McpOperation, "method">): boolean {
  if (template === "readonly") return operation.method !== "GET" && operation.method !== "POST";
  return !templateAllows(template, methodAction(operation.method));
}

function mark(operation: McpOperation, status: McpOperation["status"], code: McpOperationReason, reason = "", tool = ""): void {
  operation.status = status;
  operation.code = code;
  operation.reason = reason;
  operation.tool = tool;
}

export function applyTemplate(operations: McpOperation[], template: McpBuilderTemplate): void {
  for (const operation of operations) {
    if (operation.status === "pending" && templateSkips(template, operation)) mark(operation, "skipped", "template");
  }
}

export function nextBatch(operations: McpOperation[]): McpOperation[] {
  const pending = operations.filter((operation) => operation.status === "pending");
  if (!pending.length) return [];
  const fewest = Math.min(...pending.map((operation) => operation.attempts));
  const first = pending.find((operation) => operation.attempts === fewest)!;
  const size = first.attempts > 0 ? RETRY_BATCH_OPERATIONS : BATCH_OPERATIONS;
  const page = first.sources[0]?.url ?? "";
  const peers = pending.filter((operation) => operation.attempts === fewest);
  const ordered = [...peers.filter((operation) => (operation.sources[0]?.url ?? "") === page), ...peers.filter((operation) => (operation.sources[0]?.url ?? "") !== page)];
  return ordered.slice(0, size);
}

function sourceLine(operation: McpOperation): string {
  const where = operation.sources
    .slice(0, 3)
    .map((source) => `${source.url}${source.anchor ? `#${source.anchor}` : ""}${source.section ? ` (${source.section})` : ""}`)
    .join("; ");
  return where ? `Found on: ${where}` : "";
}

export async function batchPrompt(
  run: Pick<McpCoverageRun, "instruction" | "address" | "contextOf">,
  batch: McpOperation[],
  done: string[],
): Promise<string> {
  const contexts = await Promise.all(batch.map((operation) => run.contextOf(operation).catch(() => "")));
  const shown = new Map<string, string>();
  let room = BATCH_CONTEXT_CHARS;
  const blocks = batch.map((operation, index) => {
    const head = `### ${operation.id}: ${operation.method} ${operation.path}${operation.title ? ` — ${operation.title}` : ""}`;
    const context = clipped(contexts[index] ?? "", Math.min(OPERATION_CONTEXT_CHARS, Math.max(0, room)));
    const same = context ? shown.get(context) : undefined;
    if (context && !same) {
      shown.set(context, operation.id);
      room -= context.length;
    }
    const body = !context ? "No section text. Use search_docs to find it." : same ? `Same section as ${same}.` : context;
    return [head, sourceLine(operation), body].filter(Boolean).join("\n");
  });
  const known = run.address ? `The API is reached at ${run.address}. Use it as baseUrl and keep tool paths relative to it.` : "";
  const existing = done.length ? `Tools that already exist (do not repeat them): ${done.join(", ")}.` : "";
  return [`Request:\n${run.instruction}`, known, existing, `Operations in this batch (${batch.length}):`, blocks.join("\n\n")]
    .filter(Boolean)
    .join("\n\n");
}

function serverBase(state: McpCoverageState, address: string): string {
  return basePathOf(normalizeBaseUrl(address || state.server?.baseUrl || ""));
}

function addTool(state: McpCoverageState, tool: HostedTool, limit: number): string | null {
  const before = state.tools.length;
  const merged = mergeTools(state.tools, [tool], limit);
  if (merged.length > before) {
    state.tools = merged;
    return merged.at(-1)!.name;
  }
  const same = state.tools.find((existing) => existing.method === tool.method && existing.path === tool.path);
  return same ? same.name : null;
}

export function applyBatchAnswer(
  state: McpCoverageState,
  batch: McpOperation[],
  answer: BatchAnswer,
  options: { basePath: string; address: string; limit: number; template: McpBuilderTemplate },
): void {
  state.server ??= answer.server;
  const base = serverBase(state, options.address);
  const byId = new Map(state.operations.map((operation) => [operation.id, operation]));
  const byKey = new Map(state.operations.map((operation) => [operationKeyOf(operation, options.basePath, base), operation]));
  const inBatch = new Set(batch.map((operation) => operation.id));
  for (const { operation: id, tool } of answer.tools) {
    const target = (id && inBatch.has(id) ? byId.get(id) : undefined) ?? (tool ? byKey.get(toolKey(tool, options.basePath, base)) : undefined);
    if (!tool) {
      if (target && target.status === "pending") target.code = "invalid";
      continue;
    }
    if (target && target.status !== "pending" && target.status !== "failed") continue;
    if (!templateAllows(options.template, tool.action)) {
      if (target) mark(target, "skipped", "template");
      continue;
    }
    const name = addTool(state, tool, options.limit);
    if (!name) {
      if (target) mark(target, "skipped", "limit");
      continue;
    }
    if (target) mark(target, "covered", "", "", name);
    else if (!state.extraTools.includes(name)) state.extraTools.push(name);
  }
  for (const { operation: id, reason } of answer.skipped) {
    const target = byId.get(id);
    if (target && inBatch.has(id) && target.status === "pending") mark(target, "skipped", "model", reason);
  }
  for (const operation of batch) {
    if (operation.status !== "pending") continue;
    operation.attempts += 1;
    if (operation.attempts >= MAX_OPERATION_ATTEMPTS) mark(operation, "failed", operation.code === "invalid" ? "invalid" : "no_answer");
  }
}

function failBatch(batch: McpOperation[]): void {
  for (const operation of batch) {
    operation.attempts += 1;
    if (operation.attempts >= MAX_OPERATION_ATTEMPTS) mark(operation, "failed", "error");
  }
}

async function draftServer(ctx: AgentContext, run: McpCoverageRun): Promise<McpDraftServer | null> {
  const known = run.address ? `The API is reached at ${run.address}.` : "";
  const content = [`Request:\n${run.instruction}`, known, "Describe the API as one MCP server."].filter(Boolean).join("\n\n");
  try {
    const turn = await runAgent(ctx, SERVER_SYSTEM, content, run.attachments);
    return readDraft(turn.text).server;
  } catch (err) {
    logger.warn("mcp.builder_server_failed", errorFields(err));
    return null;
  }
}

export async function draftCoverage(run: McpCoverageRun, complete: McpBuilderComplete): Promise<McpCoverageState> {
  const { state } = run;
  const ctx: AgentContext = { complete, library: run.library, tools: libraryTools(run.library), deadline: run.deadline };
  const { basePath } = run;
  applyTemplate(state.operations, run.template);
  for (;;) {
    if (Date.now() >= run.deadline) break;
    const batch = nextBatch(state.operations);
    if (!batch.length) break;
    if (state.tools.length >= run.limit) {
      for (const operation of state.operations) if (operation.status === "pending") mark(operation, "skipped", "limit");
      break;
    }
    const prompt = await batchPrompt(run, batch, state.tools.map((tool) => tool.name));
    try {
      const turn = await runAgent(ctx, BATCH_SYSTEM, prompt, run.attachments);
      state.passes += 1;
      applyBatchAnswer(state, batch, readBatchAnswer(turn.text, run.address || state.server?.baseUrl || ""), {
        basePath,
        address: run.address,
        limit: run.limit,
        template: run.template,
      });
    } catch (err) {
      if (isBudgetError(err)) {
        finishPending(state.operations, "budget");
        await run.checkpoint(state);
        return state;
      }
      logger.warn("mcp.builder_batch_failed", { operations: batch.length, ...errorFields(err) });
      if (!state.passes && !state.tools.length && fatalModelError(err)) throw err;
      failBatch(batch);
    }
    if (!(await run.checkpoint(state))) return state;
  }
  if (!state.server && state.tools.length && Date.now() < run.deadline) {
    state.server = await draftServer(ctx, run);
    await run.checkpoint(state);
  }
  return state;
}

function isModelSetupError(err: unknown): boolean {
  return err instanceof Error && err.message === "MCP_BUILDER_MODEL";
}

export function fatalModelError(err: unknown): boolean {
  return isModelSetupError(err) || (err instanceof GateError && FATAL_STATUSES.has(err.status));
}

function discoveredOf(answer: string, pages: string[]): McpDiscoveredOperation[] {
  const reply = asMap(extractJson(answer));
  const listed = Array.isArray(reply?.operations) ? reply.operations : reply?.tools;
  if (!Array.isArray(listed)) return [];
  return listed.flatMap((raw) => {
    const record = asMap(raw);
    const method = MCP_HTTP_METHODS.find((entry) => entry === text(record?.method).toUpperCase());
    const path = text(record?.path);
    if (!method || !path) return [];
    const page = text(record?.page);
    return [{ method, path, title: text(record?.title), url: pages.includes(page) ? page : (pages[0] ?? "") }];
  });
}

export async function discoverOperations(input: {
  library: McpDocsLibrary;
  urls: string[];
  attachments: JsonMap[];
  instruction: string;
  complete: McpBuilderComplete;
  deadline: number;
  onBatch: (done: string[], found: McpDiscoveredOperation[]) => Promise<boolean>;
}): Promise<void> {
  const queue = [...input.urls];
  let attachments = input.attachments;
  let succeeded = false;
  while ((queue.length || attachments.length) && Date.now() < input.deadline) {
    const taken: McpDocsPage[] = [];
    const urls: string[] = [];
    let size = 0;
    while (queue.length && (size < DISCOVER_BATCH_CHARS || !taken.length)) {
      const url = queue.shift()!;
      urls.push(url);
      const page = await input.library.read(url);
      if (!page) continue;
      const body = clipped(page.text, DISCOVER_PAGE_CHARS);
      taken.push({ ...page, text: body });
      size += body.length;
    }
    let found: McpDiscoveredOperation[] = [];
    if (taken.length || attachments.length) {
      const content = [`Request:\n${input.instruction}`, ...taken.map((page) => `${pageHead(page)}\n${page.text}`)].join("\n\n---\n\n");
      const parts = attachments;
      attachments = [];
      try {
        const turn = await input.complete(
          [
            { role: "system", content: DISCOVER_SYSTEM },
            { role: "user", content: userContent(content, parts) },
          ],
          null,
        );
        found = discoveredOf(turn.text, taken.map((page) => page.url));
        succeeded = true;
      } catch (err) {
        if (isBudgetError(err)) throw err;
        logger.warn("mcp.builder_discover_failed", { pages: taken.length, ...errorFields(err) });
        if (!succeeded && fatalModelError(err)) throw err;
      }
    }
    if (!(await input.onBatch(urls, found))) return;
  }
}

export function coverageCounts(operations: McpOperation[]) {
  const count = (status: McpOperation["status"]) => operations.filter((operation) => operation.status === status).length;
  return { total: operations.length, covered: count("covered"), skipped: count("skipped"), failed: count("failed"), pending: count("pending") };
}

export function finishPending(operations: McpOperation[], code: McpOperationReason): void {
  for (const operation of operations) if (operation.status === "pending") mark(operation, "failed", code);
}
