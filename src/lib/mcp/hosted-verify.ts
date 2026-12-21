import { hostedErrorCode, sendHostedTool } from "@/lib/mcp/hosted";
import { parseJsonOrNull } from "@/lib/utils/json";
import { VERIFY_MAX_CALLS } from "@/schemas/mcp-verify";
import type { JsonMap } from "@/types/gateway";
import type { HostedSpec, HostedTool, HostedVerification, McpFetch, McpHostedAuth } from "@/types/mcp";
import type { McpVerifySkip, McpVerifySource, McpVerifyToolResult } from "@/types/mcp-verify";

export const VERIFY_CALL_TIMEOUT_MS = 10_000;
export const VERIFY_TOTAL_MS = 90_000;
export const VERIFY_MAX_BODY_BYTES = 512_000;

const SCHEMA_DEPTH = 4;
const SCHEMA_KEYS = 40;
const SCHEMA_CHARS = 8_000;
const SAMPLE_ITEMS = 5;
const MAX_ARG_LENGTH = 200;
const ID_FIELDS = ["id", "uuid", "key", "name", "slug"] as const;
const LIST_FIELDS = ["data", "items", "results", "records", "entries", "values", "list", "rows", "objects", "elements"] as const;
const PATH_PARAM = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const PROPERTY_NAME = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$/;
const DATA_KEY = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i;

export type VerifyExchange = { status: number; body: unknown } | { error: string };

export type VerifySend = (tool: HostedTool, args: JsonMap, signal: AbortSignal) => Promise<VerifyExchange>;

export type VerifyRunOptions = {
  allowReadPosts: boolean;
  maxCalls?: number;
  totalMs?: number;
  now?: () => number;
  at?: () => Date;
};

export type VerifyToolUpdate = { verification: HostedVerification; outputSchema?: JsonMap };

export type VerifyRun = {
  results: McpVerifyToolResult[];
  updates: Map<string, VerifyToolUpdate>;
  calls: number;
  capped: boolean;
};

type Sample = { path: string; args: JsonMap; item: JsonMap };

type Planned = { tool: HostedTool; args: JsonMap; source: McpVerifySource };

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function pathParams(tool: HostedTool): string[] {
  return [...tool.path.matchAll(PATH_PARAM)].map((match) => match[1]!);
}

export function requiredArgs(tool: HostedTool): string[] {
  const listed = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((item): item is string => typeof item === "string")
    : [];
  return [...new Set([...listed, ...pathParams(tool)])];
}

export function skipReason(tool: HostedTool, allowReadPosts: boolean): McpVerifySkip | null {
  if (tool.action !== "read") return "write";
  if (tool.method === "GET") return null;
  if (tool.method === "POST") return allowReadPosts ? null : "post";
  return "write";
}

function scalar(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && value.length <= MAX_ARG_LENGTH) return value;
  return null;
}

function normalized(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function fieldOf(item: JsonMap, arg: string, child: boolean): string | number | null {
  const exact = scalar(item[arg]);
  if (exact !== null) return exact;
  const wanted = normalized(arg);
  for (const [key, value] of Object.entries(item)) {
    if (normalized(key) === wanted) {
      const found = scalar(value);
      if (found !== null) return found;
    }
  }
  if (!child) return null;
  const preferred = wanted.endsWith("key") ? ["key"] : wanted.endsWith("name") || wanted.endsWith("slug") ? ["name", "slug"] : ["id", "uuid"];
  for (const field of [...preferred, ...ID_FIELDS]) {
    const found = scalar(item[field]);
    if (found !== null) return found;
  }
  return null;
}

function pointerOf(value: unknown, pointer: string): unknown {
  let current = value;
  for (const raw of pointer.split("/").slice(1)) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) current = current[Number(part)];
    else current = asMap(current)?.[part];
    if (current === undefined) return undefined;
  }
  return current;
}

function firstObject(list: unknown): JsonMap | null {
  return Array.isArray(list) ? (list.map(asMap).find((entry) => entry !== null) ?? null) : null;
}

export function sampleItem(tool: HostedTool, body: unknown): JsonMap | null {
  if (tool.response?.items) {
    const listed = firstObject(pointerOf(body, tool.response.items));
    if (listed) return listed;
  }
  if (Array.isArray(body)) return firstObject(body);
  const map = asMap(body);
  if (!map) return null;
  for (const field of LIST_FIELDS) {
    const listed = firstObject(map[field]);
    if (listed) return listed;
  }
  if (ID_FIELDS.some((field) => scalar(map[field]) !== null)) return map;
  const nested = Object.values(map)
    .map(firstObject)
    .find((entry) => entry !== null);
  return nested ?? map;
}

function parentOf(sample: Sample, path: string): string | null {
  if (!path.startsWith(`${sample.path}/`)) return null;
  const next = /^\{([A-Za-z][A-Za-z0-9_]*)\}/.exec(path.slice(sample.path.length + 1));
  return next?.[1] ?? null;
}

export function chainedArgs(tool: HostedTool, samples: readonly Sample[]): JsonMap | null {
  const needed = requiredArgs(tool);
  if (!needed.length) return {};
  const parents = samples
    .map((sample) => ({ sample, child: parentOf(sample, tool.path) }))
    .filter((entry): entry is { sample: Sample; child: string } => entry.child !== null)
    .sort((a, b) => b.sample.path.length - a.sample.path.length);
  const args: JsonMap = {};
  for (const arg of needed) {
    let value: string | number | null = null;
    for (const { sample, child } of parents) {
      value = scalar(sample.args[arg]) ?? fieldOf(sample.item, arg, child === arg);
      if (value !== null) break;
    }
    if (value === null) {
      for (const sample of samples) {
        value = fieldOf(sample.item, arg, false);
        if (value !== null) break;
      }
    }
    if (value === null) return null;
    args[arg] = value;
  }
  return args;
}

function exampleArgs(tool: HostedTool): JsonMap | null {
  const needed = requiredArgs(tool);
  const example = (tool.examples ?? []).find((entry) => needed.every((arg) => entry[arg] !== undefined && entry[arg] !== null));
  return example ? { ...example } : null;
}

type Shape = JsonMap;

function nullable(type: string): Shape {
  return { type: [type, "null"] };
}

function typeName(schema: Shape): string {
  const type = schema.type;
  return Array.isArray(type) ? String(type[0]) : typeof type === "string" ? type : "";
}

function mergeShapes(a: Shape, b: Shape): Shape {
  const kind = typeName(a);
  if (!kind) return b;
  if (!typeName(b)) return a;
  if (kind !== typeName(b)) return {};
  if (kind === "object") {
    const left = asMap(a.properties);
    const right = asMap(b.properties);
    if (!left || !right) return a;
    const properties: JsonMap = { ...left };
    for (const [key, value] of Object.entries(right)) {
      if (Object.keys(properties).length >= SCHEMA_KEYS && !(key in properties)) break;
      const known = asMap(properties[key]);
      const added = asMap(value) ?? {};
      properties[key] = known ? mergeShapes(known, added) : added;
    }
    return { ...a, properties };
  }
  if (kind === "array") {
    const left = asMap(a.items);
    const right = asMap(b.items);
    return left && right ? { ...a, items: mergeShapes(left, right) } : a;
  }
  return a;
}

function looksLikeMap(map: JsonMap): boolean {
  const keys = Object.keys(map);
  return keys.length > SCHEMA_KEYS || keys.some((key) => !PROPERTY_NAME.test(key) || DATA_KEY.test(key));
}

function shapeOf(value: unknown, depth: number): Shape {
  if (value === null || value === undefined) return {};
  if (typeof value === "boolean") return nullable("boolean");
  if (typeof value === "number") return nullable("number");
  if (typeof value === "string") return nullable("string");
  if (Array.isArray(value)) {
    if (depth <= 0 || !value.length) return nullable("array");
    const items = value.slice(0, SAMPLE_ITEMS).map((entry) => shapeOf(entry, depth - 1));
    return { ...nullable("array"), items: items.reduce(mergeShapes) };
  }
  const map = asMap(value);
  if (!map) return {};
  if (depth <= 0) return nullable("object");
  if (looksLikeMap(map)) {
    const values = Object.values(map)
      .slice(0, SAMPLE_ITEMS)
      .map((entry) => shapeOf(entry, depth - 1));
    return values.length ? { ...nullable("object"), additionalProperties: values.reduce(mergeShapes) } : nullable("object");
  }
  const properties: JsonMap = {};
  for (const [key, entry] of Object.entries(map)) properties[key] = shapeOf(entry, depth - 1);
  return { ...nullable("object"), properties };
}

export function inferOutputSchema(body: unknown): JsonMap | null {
  const map = asMap(body);
  if (!map || looksLikeMap(map)) return null;
  for (let depth = SCHEMA_DEPTH; depth >= 1; depth -= 1) {
    const shape = shapeOf(map, depth);
    const schema: JsonMap = { type: "object", properties: shape.properties ?? {} };
    if (JSON.stringify(schema).length <= SCHEMA_CHARS) return schema;
  }
  return null;
}

function verdict(exchange: VerifyExchange, source: McpVerifySource): Pick<HostedVerification, "status" | "httpStatus" | "code"> {
  if ("error" in exchange) return { status: "failed", code: exchange.error };
  const { status } = exchange;
  if (status >= 200 && status < 300) return { status: "passed", httpStatus: status };
  if (status === 401 || status === 403) return { status: "failed", httpStatus: status, code: "MCP_AUTH_FAILED" };
  if (status === 429 || (status === 404 && source === "example")) return { status: "untested", httpStatus: status, code: "MCP_HTTP_ERROR" };
  return { status: "failed", httpStatus: status, code: "MCP_HTTP_ERROR" };
}

function result(tool: HostedTool, patch: Partial<McpVerifyToolResult>): McpVerifyToolResult {
  return { tool: tool.name, status: "skipped", source: null, skip: null, httpStatus: null, code: "", inferred: false, ...patch };
}

export async function runVerification(tools: readonly HostedTool[], send: VerifySend, options: VerifyRunOptions): Promise<VerifyRun> {
  const now = options.now ?? Date.now;
  const at = options.at ?? (() => new Date());
  const maxCalls = Math.min(options.maxCalls ?? VERIFY_MAX_CALLS, VERIFY_MAX_CALLS);
  const deadline = now() + (options.totalMs ?? VERIFY_TOTAL_MS);
  const results = new Map<string, McpVerifyToolResult>();
  const updates = new Map<string, VerifyToolUpdate>();
  const samples: Sample[] = [];
  let calls = 0;
  let capped = false;
  let stopped = false;

  const eligible: HostedTool[] = [];
  for (const tool of tools) {
    const skip = skipReason(tool, options.allowReadPosts);
    if (skip) results.set(tool.name, result(tool, { skip }));
    else eligible.push(tool);
  }

  async function call({ tool, args, source }: Planned): Promise<void> {
    if (stopped || calls >= maxCalls || now() >= deadline) {
      capped = true;
      results.set(tool.name, result(tool, { skip: "limit", source }));
      return;
    }
    calls += 1;
    const remaining = Math.max(1, Math.min(VERIFY_CALL_TIMEOUT_MS, deadline - now()));
    const exchange = await send(tool, args, AbortSignal.timeout(remaining)).catch((err: unknown) => ({ error: hostedErrorCode(err) }));
    const outcome = verdict(exchange, source);
    if ("status" in exchange && exchange.status === 429) stopped = true;
    const verification: HostedVerification = { ...outcome, at: at().toISOString() };
    const body = outcome.status === "passed" && "body" in exchange ? exchange.body : null;
    const outputSchema = body !== null && !tool.response?.outputSchema ? inferOutputSchema(body) : null;
    const item = body !== null ? sampleItem(tool, body) : null;
    if (item) samples.push({ path: tool.path, args, item });
    updates.set(tool.name, outputSchema ? { verification, outputSchema } : { verification });
    results.set(
      tool.name,
      result(tool, {
        status: outcome.status,
        source,
        httpStatus: outcome.httpStatus ?? null,
        code: outcome.code ?? "",
        inferred: Boolean(outputSchema),
      }),
    );
  }

  const plain = eligible.filter((tool) => requiredArgs(tool).length === 0);
  let pending = eligible.filter((tool) => requiredArgs(tool).length > 0);
  for (const tool of plain) await call({ tool, args: {}, source: "plain" });

  let progressed = true;
  while (pending.length && progressed) {
    progressed = false;
    const waiting: HostedTool[] = [];
    for (const tool of pending) {
      const args = chainedArgs(tool, samples);
      if (!args) {
        waiting.push(tool);
        continue;
      }
      progressed = true;
      await call({ tool, args, source: "chained" });
    }
    pending = waiting;
  }

  for (const tool of pending) {
    const args = exampleArgs(tool);
    if (args) await call({ tool, args, source: "example" });
    else results.set(tool.name, result(tool, { skip: "args" }));
  }

  return { results: tools.map((tool) => results.get(tool.name) ?? result(tool, { skip: "args" })), updates, calls, capped };
}

export function applyVerification(rawSpec: unknown, updates: ReadonlyMap<string, VerifyToolUpdate>): JsonMap {
  const spec = asMap(rawSpec) ?? {};
  const listed = Array.isArray(spec.tools) ? spec.tools : [];
  const tools = listed.map((entry) => {
    const tool = asMap(entry);
    const name = typeof tool?.name === "string" ? tool.name : "";
    const update = name ? updates.get(name) : undefined;
    if (!tool || !update) return entry;
    const response = asMap(tool.response) ?? {};
    const adopt = update.outputSchema && !asMap(response.outputSchema);
    return {
      ...tool,
      verification: update.verification,
      ...(adopt ? { response: { ...response, outputSchema: update.outputSchema } } : {}),
    };
  });
  return { ...spec, tools };
}

async function readBody(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > VERIFY_MAX_BODY_BYTES) {
      cut = true;
      break;
    }
    chunks.push(step.value);
  }
  await reader.cancel().catch(() => undefined);
  if (cut) return null;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text.startsWith("{") || text.startsWith("[") ? parseJsonOrNull(text) : null;
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function errorCode(error: string): string {
  return ERROR_CODE.test(error) ? error : "VALIDATION";
}

export function hostedSender(baseUrl: string, internal: boolean, spec: HostedSpec, auth: McpHostedAuth, fetchImpl: McpFetch): VerifySend {
  return async (tool, args, signal) => {
    const sent = await sendHostedTool(baseUrl, internal, spec, tool, args, signal, fetchImpl, auth);
    if ("error" in sent) return { error: errorCode(sent.error) };
    const { response } = sent;
    const length = Number(response.headers.get("content-length") ?? 0);
    if (!response.ok || (Number.isFinite(length) && length > VERIFY_MAX_BODY_BYTES)) {
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: null };
    }
    return { status: response.status, body: await readBody(response) };
  };
}
