import "server-only";
import { GateError } from "@/lib/gateway/errors";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { basePathOf, normalizeBaseUrl } from "@/lib/mcp/base-url";
import { isBudgetError } from "@/lib/mcp/build-budget";
import { DRAFT_RESPONSE_FORMAT, answerEntries, readOperationEntry } from "@/lib/mcp/builder-ir";
import {
  JEV_AGENT_STEPS,
  JEV_RESPONSE_FORMAT,
  emptyLedger,
  judgeOperations,
  lessonsOf,
  recordIssues,
  type JevItem,
} from "@/lib/mcp/builder-judge";
import { blocking, hasBlocker, issueScore, lintTool } from "@/lib/mcp/builder-lint";
import { OPERATION_CONTEXT_CHARS, operationKeyOf, toolKey } from "@/lib/mcp/docs-inventory";
import { extractJson, mergeTools, readDraft, templateAllows } from "@/lib/mcp/hosted";
import { parseJsonOrNull } from "@/lib/utils/json";
import { MCP_HTTP_METHODS } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool, McpBuilderComplete, McpBuilderTemplate, McpBuilderTurn, McpDocsPage, McpDraftServer, McpToolCall } from "@/types/mcp";
import type {
  McpCoverageRun,
  McpCoverageState,
  McpDiscoveredOperation,
  McpDocsLibrary,
  McpJevIssue,
  McpOperation,
  McpOperationReason,
  McpReviewStatus,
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
export const JEV_RESERVE_MS = 30_000;
export const SPEC_LINT_CHUNK = 50;
export const MAX_FINDINGS = 8;
export const PREVIOUS_DRAFT_CHARS = 3_000;
export const JEV_FAILURE_LIMIT = 3;

const MAX_REASON = 300;
const FATAL_STATUSES = new Set([400, 401, 403, 404, 413, 415, 422]);

const SERVER_RULES = `- authType is none, bearer, basic, header, or query. authHeader is the header name when authType is header (when the API needs several key headers together, their names separated by commas), the query parameter name when authType is query, and empty otherwise. Do not invent secrets or user names.
- internal is true only when the base URL is http or on a private network.`;

const OPERATION_RULES = `- Describe every tool as an OpenAPI 3.1 operation object plus "operation" (the listed id), "name" (snake_case tool name), "action", "method", and "path".
- action is read for safe reads, write for creates and updates, delete for deletes and irreversible changes.
- path is relative to baseUrl, starts with /, and has no query string. Path parameters use {name}.
- parameters lists every path, query, header, and cookie parameter with "in" exactly as documented, a JSON Schema "schema", "required", and an "example" when the documentation shows one. Path parameters are required. For array or object query parameters set "style" (form, spaceDelimited, pipeDelimited, deepObject) and "explode" as documented.
- requestBody is {"required":true,"content":{"<media type>":{"schema":{...},"example":{...}}}} with the documented media type: application/json, application/x-www-form-urlencoded, multipart/form-data (files as {"type":"string","format":"binary"}), application/xml, text/plain, or application/octet-stream. Keep the documented nesting; a body that is an array or a single value is the schema itself. GET and DELETE calls have no body unless the documentation says so.
- responses holds the main 2xx response with its schema when documented. "x-llmhub-items" is the JSON pointer to the list in a list answer (for example "/data"). "x-llmhub-pagination" is {"kind":"cursor|page|offset|link","param":"argument that selects the page","next":"JSON pointer to the next cursor"}.
- Never add the credential (Authorization, API key) as a parameter; the server login sends it. Other headers the calls need, such as a version header, are header parameters.
- Use only what the documentation says. Do not invent operations, parameters, or fields.
- Keep each description to one or two sentences.`;

export const BATCH_SYSTEM = `You turn API documentation into MCP tools for one MCP server, one batch of operations at a time.
Return one JSON object and nothing else. No markdown.
Shape, with the server fields before operations:
{"name":"short name","description":"what the API does","baseUrl":"https://api.example.com","internal":false,"authType":"none","authHeader":"","notes":"assumptions","operations":[{"operation":"op1","name":"list_pets","action":"read","method":"get","path":"/pets","summary":"List pets","description":"what the call does","parameters":[{"name":"limit","in":"query","required":false,"description":"page size","schema":{"type":"integer"},"example":20}],"responses":{"200":{"description":"pets","content":{"application/json":{"schema":{"type":"object","properties":{"data":{"type":"array","items":{"type":"object"}}}}}}}},"x-llmhub-items":"/data"}],"skipped":[{"operation":"op2","reason":"why it is not a tool"}]}
Rules:
- The request lists operations. Each has an id, a method, a path, and the documentation section it was found in. Return exactly one entry for every listed operation: an entry in "operations" whose "operation" is that id, or an entry in "skipped" with a short reason.
- Skip an operation only when the operator's request rules it out, or when the documentation shows that it is not an HTTP call a client makes (for example an example of another call, a webhook the API sends, or a removed alias). Never skip because the batch is long.
- Read the method, path, parameters, and body fields from the section. When parameters, bodies, or types are described elsewhere, use search_docs, list_pages, and read_page before you answer. Your final answer is the JSON object, not a tool call.
- When a listed path is a concrete example (for example /nodes/pve1), use the documented path parameters instead.
- When reviewer findings are listed for an operation, fix every finding and keep what was right in the previous draft.
- The server fields describe the whole API, not this batch.
${OPERATION_RULES}
${SERVER_RULES}`;

export const SERVER_SYSTEM = `You describe the API behind some documentation as one MCP server.
Return one JSON object and nothing else. No markdown.
Shape: {"name":"short name","description":"what the API does","baseUrl":"https://api.example.com","internal":false,"authType":"none","authHeader":"","notes":"assumptions"}
Use search_docs and read_page to find the base URL and the authentication before you answer.
${SERVER_RULES}`;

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
    description:
      "Load a documentation page that was not crawled, on the site of one of the documentation links. It uses the sign-in of that link.",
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

export type CoverageReview = {
  rounds: number;
  model: string;
  jev: McpBuilderComplete | null;
  jevUntil: number;
};

export type CoverageRun = McpCoverageRun & { review?: CoverageReview };

type AgentOptions = { steps?: number; responseFormat?: JsonMap };

type Drafted = { operation: McpOperation; tool: HostedTool; candidate: boolean };

type ReviewContext = {
  run: CoverageRun;
  review: CoverageReview;
  judge: AgentContext | null;
  failures: number;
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

export function reviewerTools(library: McpDocsLibrary): JsonMap[] | null {
  return library.pageCount > 0 ? [SEARCH_DOCS, READ_PAGE] : null;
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
    const more =
      listed.next !== null
        ? `\nShowing ${cursor + 1}-${listed.next} of ${listed.total}. Call list_pages with cursor ${listed.next} for more.`
        : "";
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

async function runAgent(
  ctx: AgentContext,
  system: string,
  prompt: string,
  attachments: JsonMap[] = [],
  options: AgentOptions = {},
): Promise<McpBuilderTurn> {
  const messages: JsonMap[] = [
    { role: "system", content: system },
    { role: "user", content: userContent(prompt, attachments) },
  ];
  const steps = options.steps ?? MAX_AGENT_STEPS;
  const call = options.responseFormat ? { responseFormat: options.responseFormat } : undefined;
  let room = MAX_AGENT_CHARS - prompt.length;
  for (let step = 1; ; step += 1) {
    const offered = ctx.tools && step < steps && room > 0 && Date.now() < ctx.deadline ? ctx.tools : null;
    const turn = await ctx.complete(messages, offered, call);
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
  const rawSkipped = Array.isArray(whole.skipped) ? whole.skipped : [];
  return {
    server: reading.server,
    tools: answerEntries(whole).map((raw) => ({ operation: text(asMap(raw)?.operation), tool: readOperationEntry(raw, base) })),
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

export function isRedraft(operation: McpOperation): boolean {
  return operation.status === "pending" && Boolean(operation.review && operation.tool);
}

export function nextBatch(operations: McpOperation[]): McpOperation[] {
  const pending = operations.filter((operation) => operation.status === "pending");
  if (!pending.length) return [];
  const redrafts = pending.filter(isRedraft);
  if (redrafts.length) {
    const page = redrafts[0]!.sources[0]?.url ?? "";
    const ordered = [
      ...redrafts.filter((operation) => (operation.sources[0]?.url ?? "") === page),
      ...redrafts.filter((operation) => (operation.sources[0]?.url ?? "") !== page),
    ];
    return ordered.slice(0, RETRY_BATCH_OPERATIONS);
  }
  const fewest = Math.min(...pending.map((operation) => operation.attempts));
  const first = pending.find((operation) => operation.attempts === fewest)!;
  const size = first.attempts > 0 ? RETRY_BATCH_OPERATIONS : BATCH_OPERATIONS;
  const page = first.sources[0]?.url ?? "";
  const peers = pending.filter((operation) => operation.attempts === fewest);
  const ordered = [
    ...peers.filter((operation) => (operation.sources[0]?.url ?? "") === page),
    ...peers.filter((operation) => (operation.sources[0]?.url ?? "") !== page),
  ];
  return ordered.slice(0, size);
}

function sourceLine(operation: McpOperation): string {
  const where = operation.sources
    .slice(0, 3)
    .map((source) => `${source.url}${source.anchor ? `#${source.anchor}` : ""}${source.section ? ` (${source.section})` : ""}`)
    .join("; ");
  return where ? `Found on: ${where}` : "";
}

function findingLine(issue: McpJevIssue): string {
  const where = issue.field ? ` at ${issue.field}` : "";
  const fix = issue.fix ? ` Fix: ${issue.fix}` : "";
  const evidence = issue.evidence ? ` Evidence: "${issue.evidence}"` : "";
  return `- ${issue.severity} ${issue.category}${where}: ${issue.problem}${fix}${evidence}`;
}

function findingsBlock(operation: McpOperation, previous: HostedTool | undefined): string {
  const issues = operation.review?.issues ?? [];
  if (!issues.length) return "";
  const ordered = [...issues.filter((issue) => issue.severity !== "minor"), ...issues.filter((issue) => issue.severity === "minor")];
  const lines = ordered.slice(0, MAX_FINDINGS).map(findingLine);
  const draft = previous ? `\nPrevious draft (compiled tool):\n${clipped(JSON.stringify(previous), PREVIOUS_DRAFT_CHARS)}` : "";
  return `Reviewer findings for ${operation.id} (round ${(operation.review?.rounds ?? 0) + 1}):\n${lines.join("\n")}${draft}`;
}

export async function batchPrompt(
  run: Pick<McpCoverageRun, "instruction" | "address" | "contextOf">,
  batch: McpOperation[],
  done: string[],
  previous: (operation: McpOperation) => HostedTool | undefined = () => undefined,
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
    return [head, sourceLine(operation), body, findingsBlock(operation, previous(operation))].filter(Boolean).join("\n");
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
): Map<string, HostedTool> {
  state.server ??= answer.server;
  const base = serverBase(state, options.address);
  const byId = new Map(state.operations.map((operation) => [operation.id, operation]));
  const byKey = new Map(state.operations.map((operation) => [operationKeyOf(operation, options.basePath, base), operation]));
  const inBatch = new Set(batch.map((operation) => operation.id));
  const redrafting = new Set(batch.filter(isRedraft).map((operation) => operation.id));
  const candidates = new Map<string, HostedTool>();
  for (const { operation: id, tool } of answer.tools) {
    const target = (id && inBatch.has(id) ? byId.get(id) : undefined) ?? (tool ? byKey.get(toolKey(tool, options.basePath, base)) : undefined);
    if (target && redrafting.has(target.id)) {
      if (tool && templateAllows(options.template, tool.action) && !candidates.has(target.id)) candidates.set(target.id, tool);
      continue;
    }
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
    if (target && inBatch.has(id) && !redrafting.has(id) && target.status === "pending") mark(target, "skipped", "model", reason);
  }
  for (const operation of batch) {
    if (redrafting.has(operation.id)) {
      operation.status = "covered";
      continue;
    }
    if (operation.status !== "pending") continue;
    operation.attempts += 1;
    if (operation.attempts >= MAX_OPERATION_ATTEMPTS) mark(operation, "failed", operation.code === "invalid" ? "invalid" : "no_answer");
  }
  return candidates;
}

function failBatch(batch: McpOperation[]): void {
  for (const operation of batch) {
    if (isRedraft(operation)) {
      operation.status = "covered";
      continue;
    }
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

function specOnly(operation: McpOperation): boolean {
  return operation.sources.length > 0 && operation.sources.every((source) => source.origin === "spec");
}

function toolNamed(state: McpCoverageState, name: string): HostedTool | undefined {
  return name ? state.tools.find((tool) => tool.name === name) : undefined;
}

function reviewBase(run: CoverageRun): string {
  return run.address || run.state.server?.baseUrl || "";
}

function lintContext(run: CoverageRun) {
  return { basePath: run.basePath, serverBase: serverBase(run.state, run.address) };
}

function statusAfter(passed: boolean, judged: boolean, previous: McpOperation["review"], spec: boolean): McpReviewStatus {
  if (!passed) return "unresolved";
  if (previous?.status === "unresolved") return "fixed";
  return judged || spec ? "passed" : "unreviewed";
}

function worseDraft(candidate: { issues: McpJevIssue[]; score: number }, previous: { issues: McpJevIssue[]; score: number }): boolean {
  const candidatePasses = !blocking(candidate.issues);
  const previousPasses = !blocking(previous.issues);
  if (candidatePasses !== previousPasses) return previousPasses;
  return candidate.score < previous.score;
}

function settleDraft(ctx: ReviewContext, drafted: Drafted, issues: McpJevIssue[], score: number, judged: boolean): void {
  const { state } = ctx.run;
  const { operation } = drafted;
  const previous = operation.review;
  const rounds = (previous?.rounds ?? 0) + 1;
  state.review ??= emptyLedger(Boolean(ctx.review.jev), ctx.review.model);
  recordIssues(state.review, issues);
  let best = { issues, score };
  const kept = state.tools.some((tool) => tool.name === operation.tool);
  if (drafted.candidate && previous && kept && worseDraft({ issues, score }, previous))
    best = { issues: previous.issues, score: previous.score };
  else if (drafted.candidate && kept)
    state.tools = state.tools.map((tool) => (tool.name === operation.tool ? { ...drafted.tool, name: operation.tool } : tool));
  else if (drafted.candidate) state.tools = mergeTools(state.tools, [{ ...drafted.tool, name: operation.tool }], Number.MAX_SAFE_INTEGER);
  const passed = !blocking(best.issues);
  operation.review = { status: statusAfter(passed, judged, previous, specOnly(operation)), rounds, score: best.score, issues: best.issues };
  operation.status = !passed && rounds < ctx.review.rounds ? "pending" : "covered";
}

function missedRedraft(ctx: ReviewContext, operation: McpOperation): void {
  const review = operation.review;
  if (!review) return;
  review.rounds += 1;
  operation.status = review.rounds < ctx.review.rounds ? "pending" : "covered";
}

function jevAsk(ctx: ReviewContext) {
  return async (system: string, prompt: string): Promise<string> => {
    const turn = await runAgent(ctx.judge!, system, prompt, [], { steps: JEV_AGENT_STEPS, responseFormat: JEV_RESPONSE_FORMAT });
    return turn.text;
  };
}

async function reviewDrafts(ctx: ReviewContext, drafted: Drafted[]): Promise<boolean> {
  if (!drafted.length) return false;
  const { run, review } = ctx;
  const lintCtx = lintContext(run);
  const linted = drafted.map((entry) => ({ entry, lint: lintTool(entry.tool, entry.operation, lintCtx) }));
  const jevOpen = () => Boolean(ctx.judge) && ctx.failures < JEV_FAILURE_LIMIT && Date.now() < review.jevUntil;
  const wanted = linted.filter(({ entry, lint }) => (specOnly(entry.operation) ? hasBlocker(lint) : !hasBlocker(lint)));
  let exhausted = false;
  let verdicts = new Map<string, { score: number; issues: McpJevIssue[] }>();
  if (wanted.length && jevOpen()) {
    const items: JevItem[] = await Promise.all(
      wanted.map(async ({ entry }) => ({
        operation: entry.operation,
        tool: entry.tool,
        context: await run.contextOf(entry.operation).catch(() => ""),
      })),
    );
    const outcome = await judgeOperations(items, jevAsk(ctx), reviewBase(run), run.state.server ?? undefined);
    verdicts = outcome.verdicts;
    exhausted = outcome.exhausted;
    ctx.failures = !exhausted && !verdicts.size ? ctx.failures + 1 : 0;
  }
  for (const { entry, lint } of linted) {
    const verdict = verdicts.get(entry.operation.id);
    const issues = [...lint, ...(verdict?.issues ?? [])];
    const score = verdict ? Math.min(verdict.score, issueScore(lint)) : issueScore(issues);
    settleDraft(ctx, entry, issues, score, Boolean(verdict));
  }
  return exhausted;
}

async function reviewBatch(
  ctx: ReviewContext,
  batch: McpOperation[],
  candidates: Map<string, HostedTool>,
  redrafting: Set<string>,
): Promise<boolean> {
  const drafted: Drafted[] = [];
  for (const operation of batch) {
    if (redrafting.has(operation.id)) {
      const candidate = candidates.get(operation.id);
      if (candidate) drafted.push({ operation, tool: candidate, candidate: true });
      else missedRedraft(ctx, operation);
      continue;
    }
    if (operation.status !== "covered" || operation.review) continue;
    const tool = toolNamed(ctx.run.state, operation.tool);
    if (tool) drafted.push({ operation, tool, candidate: false });
  }
  return reviewDrafts(ctx, drafted);
}

async function reviewImported(ctx: ReviewContext): Promise<"done" | "stopped" | "exhausted"> {
  const { state } = ctx.run;
  const open = state.operations.filter(
    (operation) => operation.status === "covered" && !operation.review && operation.code !== "existing" && specOnly(operation),
  );
  for (let start = 0; start < open.length; start += SPEC_LINT_CHUNK) {
    const drafted = open.slice(start, start + SPEC_LINT_CHUNK).flatMap((operation) => {
      const tool = toolNamed(state, operation.tool);
      return tool ? [{ operation, tool, candidate: false }] : [];
    });
    if (await reviewDrafts(ctx, drafted)) return "exhausted";
    if (!(await ctx.run.checkpoint(state))) return "stopped";
  }
  return "done";
}

function reviewContext(run: CoverageRun, ctx: AgentContext): ReviewContext | null {
  if (!run.review) return null;
  run.state.review ??= emptyLedger(Boolean(run.review.jev), run.review.model);
  const judge = run.review.jev
    ? { complete: run.review.jev, library: run.library, tools: reviewerTools(run.library), deadline: ctx.deadline }
    : null;
  return { run, review: run.review, judge, failures: 0 };
}

export function batchSystem(lessons: string[]): string {
  return lessons.length
    ? `${BATCH_SYSTEM}\nLessons the reviewer found in earlier batches of this API:\n${lessons.map((lesson) => `- ${lesson}`).join("\n")}`
    : BATCH_SYSTEM;
}

async function stopForBudget(run: CoverageRun): Promise<McpCoverageState> {
  finishPending(run.state.operations, "budget");
  await run.checkpoint(run.state);
  return run.state;
}

export async function draftCoverage(run: CoverageRun, complete: McpBuilderComplete): Promise<McpCoverageState> {
  const { state } = run;
  const ctx: AgentContext = { complete, library: run.library, tools: libraryTools(run.library), deadline: run.deadline };
  const reviewing = reviewContext(run, ctx);
  const { basePath } = run;
  applyTemplate(state.operations, run.template);
  const imported = reviewing ? await reviewImported(reviewing) : "done";
  if (imported === "exhausted") return stopForBudget(run);
  if (imported === "stopped") return state;
  for (;;) {
    if (Date.now() >= run.deadline) break;
    const batch = nextBatch(state.operations);
    if (!batch.length) break;
    if (state.tools.length >= run.limit && !batch.every(isRedraft)) {
      for (const operation of state.operations) if (operation.status === "pending" && !isRedraft(operation)) mark(operation, "skipped", "limit");
      continue;
    }
    const redrafting = new Set(batch.filter(isRedraft).map((operation) => operation.id));
    const own = new Set(batch.map((operation) => operation.tool).filter(Boolean));
    const done = state.tools.map((tool) => tool.name).filter((name) => !own.has(name));
    const prompt = await batchPrompt(run, batch, done, (operation) => toolNamed(state, operation.tool));
    let candidates = new Map<string, HostedTool>();
    try {
      const turn = await runAgent(ctx, batchSystem(lessonsOf(state.review)), prompt, run.attachments, { responseFormat: DRAFT_RESPONSE_FORMAT });
      state.passes += 1;
      candidates = applyBatchAnswer(state, batch, readBatchAnswer(turn.text, run.address || state.server?.baseUrl || ""), {
        basePath,
        address: run.address,
        limit: run.limit,
        template: run.template,
      });
    } catch (err) {
      if (isBudgetError(err)) return stopForBudget(run);
      logger.warn("mcp.builder_batch_failed", { operations: batch.length, ...errorFields(err) });
      if (!state.passes && !state.tools.length && fatalModelError(err)) throw err;
      failBatch(batch);
    }
    if (reviewing && (await reviewBatch(reviewing, batch, candidates, redrafting))) return stopForBudget(run);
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
        found = discoveredOf(
          turn.text,
          taken.map((page) => page.url),
        );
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
  for (const operation of operations) {
    if (isRedraft(operation)) operation.status = "covered";
    else if (operation.status === "pending") mark(operation, "failed", code);
  }
}
