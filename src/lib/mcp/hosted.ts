import { randomUUID } from "node:crypto";
import { parseJsonOrNull } from "@/lib/utils/json";
import {
  HOSTED_ARG_HEADER_BLOCKLIST,
  MAX_HOSTED_TOOLS,
  MCP_ACTIONS,
  MCP_HTTP_METHODS,
  authHeaderNames,
  hostedSpecFieldsSchema,
  hostedToolSchema,
  mcpDraftBaseSchema,
} from "@/schemas/mcp";
import { basePathOf, joinBasePath } from "@/lib/mcp/base-url";
import { McpError } from "@/lib/mcp/errors";
import {
  applySession,
  cookieOctets,
  forgetHostedSession,
  hostedSessionTokens,
  pointerValue,
  sessionMarkers,
  type HostedSessionApplied,
} from "@/lib/mcp/hosted-session";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import type { JsonMap } from "@/types/gateway";
import type {
  HostedBody,
  HostedCallContext,
  HostedFilePart,
  HostedQueryStyle,
  HostedRequestPreview,
  HostedSpec,
  HostedTool,
  McpBuilderTemplate,
  McpDraftReading,
  McpDraftServer,
  McpFetch,
  McpHostedAuth,
  McpToolAction,
  McpToolOutcome,
  McpToolSpec,
} from "@/types/mcp";

export const BUILDER_SYSTEM = `You turn API documentation into one MCP server for an API that does not already provide MCP.
Return one JSON object and nothing else. No markdown.
Shape, with the server fields before tools:
{"name":"short name","description":"what it does","baseUrl":"https://api.example.com","internal":false,"authType":"none","authHeader":"","notes":"assumptions","tools":[{"name":"list_pets","title":"List pets","description":"what the call does","action":"read","method":"GET","path":"/pets","query":[],"inputSchema":{"type":"object","properties":{"limit":{"type":"integer","description":"page size"}},"required":[]}}]}
Rules:
- Build one tool for every operation the documentation describes that the request allows. Do not merge, sample, or shorten the list.
- Include only operations the documentation describes.
- The documentation can come as several labeled sources and attached files. Combine them into one server.
- The documentation can be many crawled pages of one site, for example an index page and one page per resource or endpoint. Such pages often describe each endpoint in prose or tables instead of a machine-readable spec. Read the method, path, parameters, and body fields from that text.
- When tools are offered, the site index lists every page that was crawled. Read the pages that describe operations before you answer: read_page returns the full text of a crawled page, list_pages finds pages, and fetch_page loads a linked page of the same site that was not crawled. Your final answer is the JSON object, not a tool call.
- action is read for safe reads, write for creates and updates, delete for deletes and irreversible changes.
- path is relative to baseUrl, starts with /, and has no query string. Path parameters use {name}; that name is a string property in inputSchema.
- Query and body fields are properties of inputSchema. For POST, PUT, and PATCH, list the query string fields in query.
- Keep each description to one sentence and each inputSchema to the fields the call takes.
- Prefer the operations the operator asked for. Skip operations they told you not to build.
- At most ${MAX_HOSTED_TOOLS} tools.
- authType is none, bearer, basic, header, or query. authHeader is the header name when authType is header (when the API needs several key headers together, their names separated by commas), the query parameter name when authType is query, and empty otherwise. Do not invent secrets or user names.
- internal is true only when the base URL is http or on a private network.`;

export const PICK_SYSTEM = `You choose which operations of an API become MCP tools.
Return one JSON object and nothing else. No markdown.
Shape: {"keep":["operation_name"]}
Keep the operations the request asks for and leave out the ones it rules out. When the request does not narrow the operations, keep all of them.`;

const HOSTED_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 1_000_000;
const PATH_PARAM = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const QUOTED_PATH_PARAM = /('?)\{([A-Za-z][A-Za-z0-9_]*)\}('?)/g;
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const QUERY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function clip(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit).trimEnd() : value;
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
}

export function continuePrompt(listed: string[]): string {
  return `Your previous answer stopped before the end. These tools already exist: ${listed.join(", ")}.
Return the same JSON shape with only the operations that are still missing. Return "tools":[] when none are missing.`;
}

export function passPrompt(part: number, parts: number, listed: string[]): string {
  const intro = `The documentation is long, so it is read in ${parts} parts. This is part ${part} of ${parts}. Build the tools for the operations described in this part, and use the tools to read other pages when an operation continues there.`;
  if (!listed.length) return intro;
  return `${intro}
These tools already exist from earlier parts: ${listed.join(", ")}.
Return the same JSON shape with the server fields and only the operations that are still missing. Return "tools":[] when none are missing.`;
}

export function cleanToolName(raw: string): string {
  const value = raw.trim();
  if (TOOL_NAME.test(value)) return value;
  const snake = value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const named = /^[a-z]/.test(snake) ? snake : `op_${snake}`;
  return named.slice(0, 64).replace(/_+$/, "");
}

export function cleanParamName(raw: string): string {
  const snake = raw
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const named = /^[A-Za-z]/.test(snake) ? snake : `p_${snake}`;
  return named.slice(0, 64).replace(/_+$/, "");
}

export function actionOfMethod(method: HostedTool["method"]): McpToolAction {
  if (method === "GET") return "read";
  if (method === "DELETE") return "delete";
  return "write";
}

export function templateAllows(template: McpBuilderTemplate, action: McpToolAction): boolean {
  if (template === "readonly") return action === "read";
  if (template === "writes") return action !== "delete";
  return true;
}

function jsonSource(answer: string): string {
  const fenced = answer.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/i);
  const source = fenced?.[1] ?? answer;
  const start = source.indexOf("{");
  return start < 0 ? "" : source.slice(start);
}

function completeObjects(source: string, from: number): unknown[] {
  const items: unknown[] = [];
  let depth = 0;
  let start = -1;
  let quoted = false;
  let escaped = false;
  for (let at = from; at < source.length; at += 1) {
    const char = source[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") {
      if (depth === 0) start = at;
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth < 0) break;
      if (depth === 0 && start >= 0) {
        const item = parseJsonOrNull(source.slice(start, at + 1));
        if (item) items.push(item);
        start = -1;
      }
    } else if (char === "]" && depth === 0) break;
  }
  return items;
}

export function extractJson(answer: string): unknown {
  const source = jsonSource(answer);
  const end = source.lastIndexOf("}");
  return end > 0 ? parseJsonOrNull(source.slice(0, end + 1)) : null;
}

function authOf(value: unknown): McpDraftServer["authType"] {
  const kind = text(value)
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (kind === "bearer" || kind === "oauth" || kind === "oauth2" || kind === "token") return "bearer";
  if (kind === "basic" || kind === "httpbasic") return "basic";
  if (kind === "query" || kind === "apikeyquery" || kind === "queryparam" || kind === "queryparameter") return "query";
  if (kind === "header" || kind === "apikey") return "header";
  return "none";
}

function serverOf(head: JsonMap | null): McpDraftServer | null {
  if (!head) return null;
  const authType = authOf(head.authType);
  const parsed = mcpDraftBaseSchema.safeParse({
    name: clip(text(head.name), 48),
    description: clip(text(head.description), 500),
    baseUrl: clip(text(head.baseUrl), 2048),
    internal: head.internal === true,
    authType,
    authHeader: authType === "header" || authType === "query" ? clip(text(head.authHeader), 64) : "",
    notes: clip(text(head.notes), 2000),
  });
  return parsed.success ? parsed.data : null;
}

function locate(raw: string, baseUrl: string): { path: string; query: string[]; renamed: Map<string, string> } | null {
  let value = raw.trim().replace(/^https?:\/\/[^/]+/i, "");
  if (!value) return null;
  const hash = value.indexOf("#");
  if (hash >= 0) value = value.slice(0, hash);
  const mark = value.indexOf("?");
  const query =
    mark >= 0
      ? value
          .slice(mark + 1)
          .split("&")
          .map((part) => part.split("=")[0]!.trim())
          .filter((name) => QUERY_NAME.test(name))
      : [];
  if (mark >= 0) value = value.slice(0, mark);
  value = `/${value}`.replace(/\/{2,}/g, "/");
  const prefix = basePathOf(baseUrl);
  if (prefix && (value === prefix || value.startsWith(`${prefix}/`))) value = value.slice(prefix.length) || "/";
  value = value.replace(/\/:([A-Za-z_][A-Za-z0-9_]*)/g, "/{$1}");
  const renamed = new Map<string, string>();
  value = value.replace(/\{([^{}]*)\}/g, (_match, inner: string) => {
    const name = cleanParamName(inner);
    renamed.set(inner, name);
    return `{${name}}`;
  });
  return { path: value, query, renamed };
}

export function normalizeTool(item: unknown, baseUrl: string): HostedTool | null {
  const record = asMap(item);
  if (!record) return null;
  const method = MCP_HTTP_METHODS.find((entry) => entry === text(record.method).toUpperCase());
  if (!method) return null;
  const located = locate(text(record.path), baseUrl);
  if (!located) return null;
  const schema = asMap(record.inputSchema) ?? {};
  const properties: JsonMap = { ...(asMap(schema.properties) ?? {}) };
  for (const [raw, name] of located.renamed) {
    if (raw === name || !(raw in properties)) continue;
    if (!(name in properties)) properties[name] = properties[raw];
    delete properties[raw];
  }
  const pathNames = [...located.path.matchAll(PATH_PARAM)].map((match) => match[1]!);
  for (const name of [...pathNames, ...located.query]) {
    if (!asMap(properties[name])) properties[name] = { type: "string" };
  }
  const query = [...new Set([...names(record.query), ...located.query])].filter((name) => QUERY_NAME.test(name) && name in properties);
  const required = [...new Set([...names(schema.required).filter((name) => name in properties), ...pathNames])];
  const inputSchema: JsonMap = { ...schema, type: "object", properties };
  if (required.length) inputSchema.required = required;
  else delete inputSchema.required;
  const action = MCP_ACTIONS.find((entry) => entry === text(record.action).toLowerCase()) ?? actionOfMethod(method);
  const parsed = hostedToolSchema.safeParse({
    name: cleanToolName(text(record.name) || `${method}_${located.path}`),
    title: clip(text(record.title), 200),
    description: clip(text(record.description), 2000),
    action,
    method,
    path: located.path,
    query: query.slice(0, 50),
    inputSchema,
  });
  return parsed.success ? parsed.data : null;
}

function callKey(tool: HostedTool): string {
  return `${tool.method} ${tool.path}`;
}

export function mergeTools(existing: HostedTool[], more: HostedTool[], limit = MAX_HOSTED_TOOLS): HostedTool[] {
  const tools = [...existing];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const tool of more) {
    if (tools.length >= limit) break;
    const taken = byName.get(tool.name);
    if (taken && callKey(taken) === callKey(tool)) continue;
    let name = tool.name;
    for (let suffix = 2; byName.has(name); suffix += 1) name = `${tool.name.slice(0, 60)}_${suffix}`;
    const added = name === tool.name ? tool : { ...tool, name };
    byName.set(name, added);
    tools.push(added);
  }
  return tools;
}

export function readDraft(answer: string): McpDraftReading {
  const source = jsonSource(answer);
  const end = source.lastIndexOf("}");
  const whole = end > 0 ? asMap(parseJsonOrNull(source.slice(0, end + 1))) : null;
  let head = whole;
  let listed: unknown[] = Array.isArray(whole?.tools) ? whole.tools : [];
  if (!whole) {
    const key = source.search(/"tools"\s*:\s*\[/);
    if (key >= 0) {
      head = asMap(parseJsonOrNull(`${source.slice(0, key).replace(/,\s*$/, "")}}`));
      listed = completeObjects(source, source.indexOf("[", key) + 1);
    }
  }
  const server = serverOf(head);
  const tools = listed.flatMap((item) => normalizeTool(item, server?.baseUrl ?? "") ?? []);
  return { server, tools: mergeTools([], tools), cut: !whole };
}

export function readPick(answer: string, tools: HostedTool[]): string[] | null {
  const known = new Set(tools.map((tool) => tool.name));
  const keep = names(asMap(extractJson(answer))?.keep).filter((name) => known.has(name));
  return keep.length ? keep : null;
}

export function hostedSpec(raw: unknown): HostedSpec {
  const map = asMap(raw);
  const listed = Array.isArray(map?.tools) ? (map?.tools as unknown[]) : [];
  const tools: HostedTool[] = [];
  for (const item of listed) {
    const parsed = hostedToolSchema.safeParse(item);
    if (parsed.success) tools.push(parsed.data);
  }
  const headers = hostedSpecFieldsSchema.shape.headers.safeParse(map?.headers);
  const session = hostedSpecFieldsSchema.shape.session.safeParse(map?.session);
  return {
    tools,
    ...(headers.success && headers.data && Object.keys(headers.data).length ? { headers: headers.data } : {}),
    ...(session.success && session.data ? { session: session.data } : {}),
  };
}

export const HOSTED_FILE_SCHEMA: JsonMap = {
  type: "object",
  description: "A file: base64 data with its name and content type, or the file_id of a file stored in the hub.",
  properties: {
    name: { type: "string", description: "File name." },
    contentType: { type: "string", description: "Media type, for example application/pdf." },
    data: { type: "string", description: "Base64 file content." },
    file_id: { type: "string", description: "Id of a file stored in the hub." },
  },
};

const PROJECTION_NAMES = ["fields", "response_fields", "select_fields"] as const;
const MAX_PROJECTION_PATHS = 50;

const PROJECTION_SCHEMA: JsonMap = {
  type: "array",
  items: { type: "string" },
  maxItems: MAX_PROJECTION_PATHS,
  description:
    "Optional. Return only these fields of the answer, as dotted paths such as id or owner.name. List answers apply them to each item.",
};

function answersJson(tool: HostedTool): boolean {
  const response = tool.response;
  if (!response || response.kind === "text" || response.kind === "binary") return false;
  return response.kind === "json" || Boolean(response.outputSchema) || Boolean(response.items);
}

export function projectionArg(tool: HostedTool): string | null {
  if (!answersJson(tool)) return null;
  const properties = asMap(tool.inputSchema.properties) ?? {};
  return PROJECTION_NAMES.find((name) => !Object.hasOwn(properties, name)) ?? null;
}

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_ONE = new Set([
  "items",
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
]);
const SCHEMA_LISTS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const RELAXED_KEYS = new Set(["required", "minItems", "minProperties"]);
const UNSAFE_KEYS = new Set(["__proto__"]);

function nullable(type: unknown): unknown {
  if (typeof type === "string") return type === "null" ? type : [type, "null"];
  if (Array.isArray(type)) return type.includes("null") ? type : [...type, "null"];
  return type;
}

function relaxedSchema(node: unknown, depth: number): unknown {
  const map = asMap(node);
  if (!map) return node;
  if (depth > 32) return {};
  const relaxedValue = (key: string, value: unknown): unknown => {
    const children = SCHEMA_MAPS.has(key) ? asMap(value) : null;
    if (children) return Object.fromEntries(Object.entries(children).map(([name, child]) => [name, relaxedSchema(child, depth + 1)]));
    if (SCHEMA_ONE.has(key)) return relaxedSchema(value, depth + 1);
    if (SCHEMA_LISTS.has(key) && Array.isArray(value)) return value.map((child) => relaxedSchema(child, depth + 1));
    return value;
  };
  const out: JsonMap = Object.fromEntries(
    Object.entries(map)
      .filter(([key]) => !RELAXED_KEYS.has(key) && !UNSAFE_KEYS.has(key))
      .map(([key, value]) => [key, relaxedValue(key, value)]),
  );
  if (out.type !== undefined) out.type = nullable(out.type);
  if (Array.isArray(out.enum) && !out.enum.includes(null)) out.enum = [...out.enum, null];
  return out;
}

function typesOf(schema: JsonMap): string[] {
  if (typeof schema.type === "string") return [schema.type];
  return Array.isArray(schema.type) ? schema.type.filter((item): item is string => typeof item === "string") : [];
}

function rootKind(schema: JsonMap): "object" | "array" | "value" {
  const types = typesOf(schema).filter((type) => type !== "null");
  if (types.includes("array") || (!types.length && schema.items !== undefined)) return "array";
  if (types.includes("object") || (!types.length && schema.properties !== undefined)) return "object";
  return types.length ? "value" : "object";
}

export function mcpOutputSchema(schema: JsonMap): JsonMap | null {
  if (JSON.stringify(schema).length > 32_000) return null;
  const relaxed = relaxedSchema(schema, 0) as JsonMap;
  const kind = rootKind(schema);
  if (kind === "object") return { ...relaxed, type: "object" };
  return { type: "object", properties: { [kind === "array" ? "items" : "value"]: relaxed } };
}

export function hostedStructured(value: unknown): JsonMap {
  if (Array.isArray(value)) return { items: value };
  const map = asMap(value);
  return map ?? (value === undefined ? {} : { value });
}

export function toolSpecOf(tool: HostedTool): McpToolSpec {
  const projection = projectionArg(tool);
  const inputSchema: JsonMap = { ...tool.inputSchema, type: "object" };
  if (projection) inputSchema.properties = { ...(asMap(tool.inputSchema.properties) ?? {}), [projection]: PROJECTION_SCHEMA };
  const outputSchema = tool.response?.outputSchema ? mcpOutputSchema(tool.response.outputSchema) : null;
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema,
    action: tool.action,
    ...(outputSchema ? { outputSchema } : {}),
  };
}

function allowedKeys(schema: JsonMap): Set<string> {
  const properties = asMap(schema.properties);
  return new Set(properties ? Object.keys(properties) : []);
}

function queryValue(value: unknown): string | null {
  if (typeof value === "string") return value.slice(0, 2000);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return null;
  return JSON.stringify(value).slice(0, 2000);
}

const MAX_VALUE_CHARS = 2_000;
const MAX_URL_CHARS = 8_000;
const MAX_HEADER_CHARS = 4_000;
const MAX_BODY_BYTES = 20_000_000;
const MAX_BINARY_BYTES = 20_000_000;
const MAX_PREVIEW_CHARS = 8_000;
const MAX_TEXT_CHARS = 16_000;
const MAX_STRUCTURED_CHARS = 64_000;
const MAX_NESTING = 6;
const AUTH_MARKER = "<auth>";
const SENDS_BODY = new Set<HostedTool["method"]>(["POST", "PUT", "PATCH"]);
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const PART_MEDIA_TYPE = /^[A-Za-z0-9!#$&^_.+-]{1,64}\/[A-Za-z0-9!#$&^_.+-]{1,64}$/;
const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;
const DATA_URL = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,([\s\S]*)$/;

type Pair = { name: string; value: string };

type FileRef =
  | { kind: "inline"; part: HostedFilePart }
  | { kind: "hub"; id: string; filename: string; contentType: string }
  | { kind: "bad"; reason: string };

type BodyPlan = { contentType: string; text?: string; bytes?: Uint8Array; preview: string };

type Composed = {
  method: HostedTool["method"];
  url: URL;
  headers: Record<string, string>;
  cookies: string[];
  body?: BodyPlan;
};

type ComposeMode = { hubFiles: ReadonlyMap<string, HostedFilePart>; preview: boolean };

class ComposeError extends Error {}

function scalarText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function looseText(value: unknown): string {
  return scalarText(value) ?? JSON.stringify(value) ?? "";
}

function clipValue(value: string): string {
  return value.slice(0, MAX_VALUE_CHARS);
}

function deepPairs(prefix: string, value: unknown, depth: number): Pair[] {
  if (value === null || value === undefined) return [];
  const scalar = scalarText(value);
  if (scalar !== null) return [{ name: prefix, value: clipValue(scalar) }];
  if (depth >= MAX_NESTING) return [{ name: prefix, value: clipValue(JSON.stringify(value)) }];
  if (Array.isArray(value)) {
    if (value.every((item) => scalarText(item) !== null))
      return value.map((item) => ({ name: `${prefix}[]`, value: clipValue(scalarText(item)!) }));
    return value.flatMap((item, index) => deepPairs(`${prefix}[${index}]`, item, depth + 1));
  }
  return Object.entries(value as JsonMap).flatMap(([key, item]) => deepPairs(`${prefix}[${key}]`, item, depth + 1));
}

export function queryPairs(name: string, value: unknown, style: HostedQueryStyle = "form", explode?: boolean): Pair[] {
  if (value === null || value === undefined) return [];
  if (style === "json") {
    const encoded = queryValue(value);
    return encoded === null ? [] : [{ name, value: encoded }];
  }
  const exploded = explode ?? style === "form";
  const scalar = scalarText(value);
  if (scalar !== null) return [{ name, value: clipValue(scalar) }];
  if (style === "deepObject" && asMap(value)) return deepPairs(name, value, 0);
  if (Array.isArray(value)) {
    const items = value.filter((item) => item !== null && item !== undefined).map((item) => clipValue(looseText(item)));
    if (exploded) return items.map((item) => ({ name, value: item }));
    const separator = style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",";
    return items.length ? [{ name, value: clipValue(items.join(separator)) }] : [];
  }
  const entries = Object.entries(value as JsonMap).filter(([, item]) => item !== null && item !== undefined);
  if (exploded) return entries.map(([key, item]) => ({ name: key, value: clipValue(looseText(item)) }));
  return entries.length ? [{ name, value: clipValue(entries.flatMap(([key, item]) => [key, looseText(item)]).join(",")) }] : [];
}

function simpleText(value: unknown, explode: boolean): string | null {
  if (value === null || value === undefined) return null;
  const scalar = scalarText(value);
  if (scalar !== null) return scalar;
  if (Array.isArray(value)) return value.map(looseText).join(",");
  const entries = Object.entries(value as JsonMap);
  return explode
    ? entries.map(([key, item]) => `${key}=${looseText(item)}`).join(",")
    : entries.flatMap(([key, item]) => [key, looseText(item)]).join(",");
}

function controlChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
}

function unsafeHeaderChar(char: string): boolean {
  return (controlChar(char) && char !== "\t") || char.charCodeAt(0) > 255;
}

function safeHeaderText(value: string): string {
  if (value.length > MAX_HEADER_CHARS || [...value].some(unsafeHeaderChar)) throw new ComposeError("VALIDATION");
  return value;
}

function putHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === lower) delete headers[key];
  headers[name] = value;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function cleanFilename(raw: string, fallback: string): string {
  const name = [...raw]
    .map((char) => (controlChar(char) || char === '"' || char === "\\" || char === "/" ? "_" : char))
    .join("")
    .trim()
    .slice(0, 200);
  return name || fallback;
}

function cleanPartType(raw: unknown, fallback = "application/octet-stream"): string {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return PART_MEDIA_TYPE.test(value) ? value : fallback;
}

function decodedBase64(raw: string): Uint8Array | null {
  const compact = raw.replace(/\s+/g, "");
  if (compact.length > Math.ceil((MAX_BODY_BYTES * 4) / 3) + 4 || !BASE64.test(compact)) return null;
  return Buffer.from(compact, compact.includes("-") || compact.includes("_") ? "base64url" : "base64");
}

function percentDecoded(raw: string): Uint8Array | null {
  try {
    return Buffer.from(decodeURIComponent(raw), "utf8");
  } catch {
    return null;
  }
}

function fileRef(value: unknown, fallbackName: string): FileRef {
  if (typeof value === "string") {
    const data = DATA_URL.exec(value);
    if (data) {
      const bytes = data[3] ? decodedBase64(data[4]!) : percentDecoded(data[4]!);
      if (!bytes) return { kind: "bad", reason: "VALIDATION" };
      return { kind: "inline", part: { filename: fallbackName, contentType: cleanPartType(data[1]), data: bytes } };
    }
    const bytes = decodedBase64(value);
    return bytes
      ? { kind: "inline", part: { filename: fallbackName, contentType: "application/octet-stream", data: bytes } }
      : { kind: "bad", reason: "VALIDATION" };
  }
  const map = asMap(value);
  if (!map) return { kind: "bad", reason: "VALIDATION" };
  const filename = cleanFilename(text(map.name) || text(map.filename), fallbackName);
  const contentType = cleanPartType(map.contentType ?? map.content_type ?? map.mimeType);
  if (typeof map.file_id === "string" && map.file_id.trim()) return { kind: "hub", id: map.file_id.trim().slice(0, 200), filename, contentType };
  if (typeof map.data !== "string") return { kind: "bad", reason: "VALIDATION" };
  const bytes = decodedBase64(map.data);
  return bytes ? { kind: "inline", part: { filename, contentType, data: bytes } } : { kind: "bad", reason: "VALIDATION" };
}

function filePart(value: unknown, fallbackName: string, mode: ComposeMode): HostedFilePart & { label?: string } {
  const ref = fileRef(value, fallbackName);
  if (ref.kind === "bad") throw new ComposeError(ref.reason);
  if (ref.kind === "inline") return ref.part;
  const stored = mode.hubFiles.get(ref.id);
  if (stored) {
    return {
      data: stored.data,
      contentType: cleanPartType(stored.contentType),
      filename: ref.filename === fallbackName ? cleanFilename(stored.filename, fallbackName) : ref.filename,
    };
  }
  if (!mode.preview) throw new ComposeError("File not found.");
  return { filename: ref.filename, contentType: ref.contentType, data: new Uint8Array(), label: `<hub file ${ref.id}>` };
}

export function hostedFileIds(tool: HostedTool, args: JsonMap): string[] {
  const body = tool.body;
  if (!body) return [];
  const sources = [...(body.files ?? []), ...(body.encoding === "binary" && body.root ? [body.root] : [])];
  const ids = new Set<string>();
  for (const arg of sources) {
    const value = args[arg];
    for (const item of Array.isArray(value) ? value : [value]) {
      const ref = item === undefined ? null : fileRef(item, arg);
      if (ref?.kind === "hub") ids.add(ref.id);
    }
  }
  return [...ids];
}

function quotedName(value: string): string {
  return value.replace(/[\r\n]/g, " ").replace(/"/g, "%22");
}

function xmlEscape(value: string): string {
  return value.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function xmlOf(name: string, value: unknown, depth: number): string {
  if (!XML_NAME.test(name)) throw new ComposeError("VALIDATION");
  if (value === null || value === undefined) return `<${name}/>`;
  const scalar = scalarText(value);
  if (scalar !== null) return `<${name}>${xmlEscape(scalar)}</${name}>`;
  if (depth >= MAX_NESTING) return `<${name}>${xmlEscape(JSON.stringify(value))}</${name}>`;
  if (Array.isArray(value)) return value.map((item) => xmlOf(name, item, depth + 1)).join("");
  return `<${name}>${Object.entries(value as JsonMap)
    .map(([key, item]) => xmlOf(key, item, depth + 1))
    .join("")}</${name}>`;
}

function textBody(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function binaryPreview(part: HostedFilePart & { label?: string }): string {
  return part.label ?? `<${part.data.byteLength} bytes ${part.contentType}>`;
}

function multipartBody(fields: [string, unknown][], files: [string, (HostedFilePart & { label?: string })[]][], boundary: string): BodyPlan {
  const chunks: Uint8Array[] = [];
  const preview: string[] = [];
  const push = (head: string, body: Uint8Array | string, shown: string) => {
    chunks.push(
      Buffer.from(`--${boundary}\r\n${head}\r\n\r\n`, "utf8"),
      typeof body === "string" ? Buffer.from(body, "utf8") : body,
      Buffer.from("\r\n", "utf8"),
    );
    preview.push(`--${boundary}\r\n${head}\r\n\r\n${shown}\r\n`);
  };
  for (const [name, value] of fields) {
    const items = Array.isArray(value) && value.every((item) => scalarText(item) !== null) ? value : [value];
    for (const item of items) {
      if (item === null || item === undefined) continue;
      const scalar = scalarText(item);
      const head = `Content-Disposition: form-data; name="${quotedName(name)}"${scalar === null ? "\r\nContent-Type: application/json" : ""}`;
      const content = scalar ?? JSON.stringify(item);
      push(head, content, content);
    }
  }
  for (const [name, parts] of files) {
    for (const part of parts) {
      const head = `Content-Disposition: form-data; name="${quotedName(name)}"; filename="${quotedName(part.filename)}"\r\nContent-Type: ${part.contentType}`;
      push(head, part.data, binaryPreview(part));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  preview.push(`--${boundary}--\r\n`);
  return { contentType: `multipart/form-data; boundary=${boundary}`, bytes: Buffer.concat(chunks), preview: preview.join("") };
}

function withBoundary(contentType: string, fallback: string): string {
  const boundary = fallback.slice(fallback.indexOf("boundary="));
  return /boundary=/i.test(contentType) ? contentType : `${contentType}; ${boundary}`;
}

function bodyPlan(tool: HostedTool, rest: [string, unknown][], mode: ComposeMode): BodyPlan | undefined {
  const spec: HostedBody = tool.body ?? { encoding: "json" };
  const wire = (arg: string) => spec.fields?.[arg] ?? arg;
  const fileArgs = new Set(spec.encoding === "multipart" ? (spec.files ?? []) : []);
  const values = new Map(rest);
  const rootArg = spec.root && values.has(spec.root) ? spec.root : undefined;
  const plain = rest.filter(([key]) => !fileArgs.has(key));
  const files = rest.filter(([key]) => fileArgs.has(key));

  if (spec.encoding === "binary") {
    const source = rootArg ?? (rest.length === 1 ? rest[0]![0] : undefined);
    if (!source) return undefined;
    const part = filePart(values.get(source), source, mode);
    const contentType = spec.contentType ?? part.contentType;
    return { contentType, bytes: part.data, preview: binaryPreview({ ...part, contentType }) };
  }

  if (spec.encoding === "text") {
    const source = rootArg ?? (rest.length === 1 ? rest[0]![0] : undefined);
    if (!source) return undefined;
    const content = textBody(values.get(source));
    return { contentType: spec.contentType ?? "text/plain; charset=utf-8", text: content, preview: content };
  }

  let payload: unknown;
  if (rootArg) payload = values.get(rootArg);
  else if (plain.length) payload = Object.fromEntries(plain.map(([key, value]) => [wire(key), value]));
  if (spec.into && payload !== undefined) payload = { [spec.into]: payload };
  if (spec.fixed) payload = asMap(payload) ? { ...(payload as JsonMap), ...spec.fixed } : payload === undefined ? { ...spec.fixed } : payload;

  if (spec.encoding === "multipart") {
    if (payload === undefined && !files.length) return undefined;
    const fields = asMap(payload)
      ? Object.entries(payload as JsonMap)
      : payload === undefined
        ? []
        : [[wire(rootArg ?? "body"), payload] as [string, unknown]];
    const parts = files.map(
      ([key, value]) =>
        [
          wire(key),
          (Array.isArray(value) ? value : [value])
            .filter((item) => item !== null && item !== undefined)
            .map((item) => filePart(item, key, mode)),
        ] as [string, (HostedFilePart & { label?: string })[]],
    );
    const boundary = `llmhub-${randomUUID().replace(/-/g, "")}`;
    const plan = multipartBody(fields, parts, boundary);
    return spec.contentType ? { ...plan, contentType: withBoundary(spec.contentType, plan.contentType) } : plan;
  }

  if (payload === undefined) return undefined;

  if (spec.encoding === "form") {
    const content =
      typeof payload === "string"
        ? payload
        : new URLSearchParams(
            Object.entries(asMap(payload) ?? {})
              .flatMap(([key, value]) =>
                Array.isArray(value) && value.every((item) => scalarText(item) !== null)
                  ? value.map((item) => ({ name: key, value: String(item) }))
                  : deepPairs(key, value, 0),
              )
              .map((pair) => [pair.name, pair.value]),
          ).toString();
    return { contentType: spec.contentType ?? "application/x-www-form-urlencoded", text: content, preview: content };
  }

  if (spec.encoding === "xml") {
    const map = asMap(payload);
    const entries = map ? Object.entries(map) : [];
    const content =
      typeof payload === "string"
        ? payload
        : entries.length === 1 && !Array.isArray(entries[0]![1])
          ? `<?xml version="1.0" encoding="UTF-8"?>${xmlOf(entries[0]![0], entries[0]![1], 0)}`
          : `<?xml version="1.0" encoding="UTF-8"?>${xmlOf("request", payload, 0)}`;
    return { contentType: spec.contentType ?? "application/xml", text: content, preview: content };
  }

  const content = JSON.stringify(payload);
  return { contentType: spec.contentType ?? "application/json", text: content, preview: content };
}

function defaultAccept(tool: HostedTool): string {
  if (tool.response?.kind === "binary") return "*/*";
  if (tool.response?.kind === "text") return "text/plain, */*;q=0.8";
  return "application/json";
}

function compose(baseUrl: string, spec: Pick<HostedSpec, "headers">, tool: HostedTool, args: JsonMap, mode: ComposeMode): Composed {
  const used = new Set<string>();
  let missing = false;
  const path = tool.path.replace(QUOTED_PATH_PARAM, (_match, open: string, name: string, close: string) => {
    used.add(name);
    const value = args[name];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      missing = true;
      return "";
    }
    const quoted = open === "'" && close === "'";
    const text = quoted ? String(value).replace(/'/g, "''") : String(value);
    return `${open}${encodeURIComponent(text).replace(/'/g, "%27")}${close}`;
  });
  if (missing || path.includes("..") || !path.startsWith("/") || path.startsWith("//")) throw new ComposeError("VALIDATION");
  if (!URL.canParse(baseUrl)) throw new ComposeError("MCP_URL_INVALID");
  const base = new URL(baseUrl);
  const url = new URL(base.origin);
  url.pathname = joinBasePath(base.pathname.replace(/\/+$/, ""), path);
  const headers: Record<string, string> = { Accept: defaultAccept(tool) };
  for (const [name, value] of [...Object.entries(spec.headers ?? {}), ...Object.entries(tool.headers ?? {})]) {
    if (!HOSTED_ARG_HEADER_BLOCKLIST.has(name.toLowerCase()) || name.toLowerCase() === "accept") putHeader(headers, name, safeHeaderText(value));
  }
  if (tool.response?.accept) putHeader(headers, "Accept", safeHeaderText(tool.response.accept));
  const known = allowedKeys(tool.inputSchema);
  const open = tool.inputSchema.additionalProperties === true;
  const params = new Map((tool.params ?? []).map((param) => [param.arg, param]));
  const legacyQuery = new Set(tool.query);
  const query: Pair[] = [];
  const cookies: string[] = [];
  const rest: [string, unknown][] = [];
  for (const [key, value] of Object.entries(args)) {
    if (used.has(key) || (!known.has(key) && !open) || value === undefined) continue;
    const param = params.get(key);
    if (param?.in === "path") continue;
    if (param?.in === "query") {
      query.push(...queryPairs(param.name, value, param.style, param.explode));
      continue;
    }
    if (param?.in === "header") {
      const content = simpleText(value, param.explode ?? false);
      if (content !== null && !HOSTED_ARG_HEADER_BLOCKLIST.has(param.name.toLowerCase()))
        putHeader(headers, param.name, safeHeaderText(content));
      continue;
    }
    if (param?.in === "cookie") {
      const content = simpleText(value, param.explode ?? false);
      if (content !== null) cookies.push(`${param.name}=${cookieOctets(safeHeaderText(content))}`);
      continue;
    }
    if (legacyQuery.has(key)) {
      const encoded = queryValue(value);
      if (encoded !== null) query.push({ name: key, value: encoded });
      continue;
    }
    rest.push([key, value]);
  }
  const sendsBody = SENDS_BODY.has(tool.method) || (Boolean(tool.body) && tool.method === "DELETE");
  if (!sendsBody) {
    for (const [key, value] of rest) {
      const encoded = queryValue(value);
      if (encoded !== null) query.push({ name: key, value: encoded });
    }
  }
  for (const pair of query) url.searchParams.append(pair.name, pair.value);
  if (url.toString().length > MAX_URL_CHARS) throw new ComposeError("VALIDATION");
  const body = sendsBody ? bodyPlan(tool, rest, mode) : undefined;
  const size = body?.bytes?.byteLength ?? (body?.text ? Buffer.byteLength(body.text, "utf8") : 0);
  if (size > MAX_BODY_BYTES) throw new ComposeError("The request body is too large.");
  if (body) putHeader(headers, "Content-Type", body.contentType);
  return { method: tool.method, url, headers, cookies, ...(body ? { body } : {}) };
}

function composed(
  baseUrl: string,
  spec: Pick<HostedSpec, "headers">,
  tool: HostedTool,
  args: JsonMap,
  mode: ComposeMode,
): Composed | { error: string } {
  try {
    return compose(baseUrl, spec, tool, args, mode);
  } catch (err) {
    if (err instanceof ComposeError) return { error: err.message };
    if (err instanceof URIError) return { error: "VALIDATION" };
    throw err;
  }
}

function withoutProjection(tool: HostedTool, args: JsonMap): { args: JsonMap; fields: string[][] | null } {
  const projection = projectionArg(tool);
  if (!projection || !(projection in args)) return { args, fields: null };
  const { [projection]: raw, ...rest } = args;
  const paths = Array.isArray(raw)
    ? raw
        .filter((item): item is string => typeof item === "string")
        .slice(0, MAX_PROJECTION_PATHS)
        .map((item) => item.trim().slice(0, 200).split(".").filter(Boolean))
        .filter((segments) => segments.length > 0)
    : [];
  return { args: rest, fields: paths.length ? paths : null };
}

export function buildHostedRequest(
  baseUrl: string,
  tool: HostedTool,
  args: JsonMap,
  spec: Pick<HostedSpec, "headers"> = {},
): { url: string; method: string; body?: string } | { error: string } {
  const built = composed(baseUrl, spec, tool, withoutProjection(tool, args).args, { hubFiles: new Map(), preview: true });
  if ("error" in built) return built;
  return {
    url: built.url.toString(),
    method: built.method,
    ...(built.body?.text !== undefined ? { body: built.body.text } : built.body ? { body: built.body.preview } : {}),
  };
}

function clipPreview(value: string): string {
  return value.length > MAX_PREVIEW_CHARS ? `${value.slice(0, MAX_PREVIEW_CHARS)}\n[truncated]` : value;
}

export function renderHostedRequest(
  baseUrl: string,
  spec: Pick<HostedSpec, "headers" | "session">,
  tool: HostedTool,
  args: JsonMap,
  server?: Pick<McpDraftServer, "authType" | "authHeader">,
): HostedRequestPreview | { error: string } {
  const built = composed(baseUrl, spec, tool, withoutProjection(tool, args).args, { hubFiles: new Map(), preview: true });
  if ("error" in built) return built;
  const headers = { ...built.headers };
  const cookies = [...built.cookies];
  const extraQuery: string[] = [];
  if (spec.session) {
    const applied = applySession(spec.session, sessionMarkers(spec.session));
    for (const [name, value] of Object.entries(applied.headers)) putHeader(headers, name, value);
    cookies.push(...applied.cookies);
    for (const [name, value] of Object.entries(applied.query)) extraQuery.push(`${encodeURIComponent(name)}=${value}`);
  } else if (server?.authType === "bearer") putHeader(headers, "Authorization", `Bearer ${AUTH_MARKER}`);
  else if (server?.authType === "basic") putHeader(headers, "Authorization", `Basic ${AUTH_MARKER}`);
  else if (server?.authType === "header" && server.authHeader) {
    for (const name of authHeaderNames(server.authHeader)) putHeader(headers, name, AUTH_MARKER);
  } else if (server?.authType === "query" && server.authHeader) extraQuery.push(`${encodeURIComponent(server.authHeader)}=${AUTH_MARKER}`);
  if (cookies.length) putHeader(headers, "Cookie", cookies.join("; "));
  const url = built.url.toString();
  const joined = extraQuery.length ? `${url}${built.url.search ? "&" : "?"}${extraQuery.join("&")}` : url;
  return { method: built.method, url: joined, headers, body: clipPreview(built.body?.preview ?? "") };
}

async function readLimited(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < limit) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    chunks.push(step.value);
  }
  await reader.cancel().catch(() => undefined);
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n[truncated]` : text;
}

async function readBytes(response: Response, limit: number): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(step.value);
  }
  return Buffer.concat(chunks);
}

const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_NODATA"]);

const TLS_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "EPROTO",
]);

const ERROR_CODE = /^[A-Z0-9_]+$/;

function systemCode(err: unknown): unknown {
  const own = (err as { code?: unknown } | null)?.code;
  return own ?? (err as { cause?: { code?: unknown } } | null)?.cause?.code;
}

export function hostedErrorCode(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (err instanceof McpError) return err.code;
  if (cause instanceof McpError) return cause.code;
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "MCP_TIMEOUT";
  const code = systemCode(err);
  if (typeof code === "string" && DNS_CODES.has(code)) return "MCP_DNS_FAILED";
  if (typeof code === "string" && (TLS_CODES.has(code) || code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL"))) return "MCP_TLS_FAILED";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return "MCP_TIMEOUT";
  if (err instanceof Error && ERROR_CODE.test(err.message)) return err.message;
  return "MCP_UNREACHABLE";
}

const MIN_REDACTED_LENGTH = 6;

function secretsOf(auth: McpHostedAuth, extra: readonly string[] = []): string[] {
  const values = [
    ...Object.values(auth.query),
    ...Object.values(auth.headers).flatMap((value) => [value, value.slice(value.indexOf(" ") + 1)]),
    ...(auth.login ? [auth.login.password] : []),
    ...extra,
  ];
  const variants = values.flatMap((value) => [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2)]);
  return [...new Set(variants)].filter((value) => value.length >= MIN_REDACTED_LENGTH).sort((a, b) => b.length - a.length);
}

export function withoutSecrets(text: string, auth: McpHostedAuth, extra: readonly string[] = []): string {
  return secretsOf(auth, extra).reduce((out, secret) => out.split(secret).join("[redacted]"), text);
}

const BINARY_TYPE =
  /^(?:image\/(?!svg)|audio\/|video\/|font\/|application\/(?:pdf|octet-stream|zip|gzip|x-gzip|x-tar|x-7z-compressed|x-rar-compressed|vnd\.openxmlformats|vnd\.ms-|vnd\.oasis\.opendocument|msword|x-protobuf|protobuf|x-msdownload))/;
const STORED_TYPE =
  /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|tiff)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/(?:pdf|zip|gzip|octet-stream)|text\/csv)$/;
const FILE_NOTE = "Links open without an API key and expire after 7 days.";
const SKIPPED_RESPONSE_HEADERS = new Set(["set-cookie", "authorization", "proxy-authenticate", "www-authenticate"]);

type AnswerKind = "json" | "text" | "binary";

function mediaTypeOf(header: string | null): string {
  return (header ?? "").split(";")[0]!.trim().toLowerCase();
}

function answerKind(tool: HostedTool, type: string): AnswerKind {
  if (tool.response?.kind === "binary") return "binary";
  if (type === "application/json" || type.endsWith("+json") || type.includes("/json")) return "json";
  if (BINARY_TYPE.test(type)) return "binary";
  return tool.response?.kind === "json" ? "json" : "text";
}

function extensionOf(type: string): string {
  const subtype = type.split("/")[1] ?? "";
  const known: Record<string, string> = { jpeg: "jpg", "octet-stream": "bin", "svg+xml": "svg", plain: "txt", "x-gzip": "gz" };
  const extension = known[subtype] ?? subtype.replace(/[^a-z0-9]/g, "").slice(0, 8);
  return extension ? `.${extension}` : "";
}

function dispositionName(header: string | null): string {
  const value = header ?? "";
  const encoded = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(value)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      return "";
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/.exec(value)?.[1]?.trim() ?? "";
}

function storedFilename(tool: HostedTool, response: Response, type: string): string {
  const named = dispositionName(response.headers.get("content-disposition"))
    .replace(/[^\w.-]/g, "_")
    .slice(0, 120);
  return named || `${tool.name}${extensionOf(type)}`;
}

function responseHeaderNote(tool: HostedTool, response: Response, redact: (value: string) => string): string {
  const wanted = [...(tool.response?.headers ?? []), "Location"];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const name of wanted) {
    const lower = name.toLowerCase();
    if (seen.has(lower) || SKIPPED_RESPONSE_HEADERS.has(lower)) continue;
    seen.add(lower);
    const value = response.headers.get(name);
    if (value) lines.push(`${name}: ${redact(value).slice(0, 500)}`);
  }
  return lines.length ? `Response headers: ${lines.join("; ")}` : "";
}

function linkNext(header: string | null): string | null {
  for (const part of (header ?? "").split(/,(?=\s*<)/)) {
    const match = /<([^>]*)>(.*)/.exec(part.trim());
    if (match && /;\s*rel\s*=\s*"?(?:[^";]*\s)?next(?:\s[^";]*)?"?/i.test(match[2]!)) return match[1]!;
  }
  return null;
}

function wireNameOf(tool: HostedTool, arg: string): string {
  return tool.params?.find((param) => param.arg === arg && param.in === "query")?.name ?? arg;
}

function listOf(value: unknown, pointer: string | undefined): unknown[] | null {
  const target = pointer ? pointerValue(value, pointer) : value;
  return Array.isArray(target) ? target : null;
}

function largestListPointer(value: unknown): string | undefined {
  const map = asMap(value);
  if (!map) return undefined;
  let best: string | undefined;
  let size = -1;
  for (const [key, item] of Object.entries(map)) {
    if (Array.isArray(item) && item.length > size) {
      best = `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      size = item.length;
    }
  }
  return best;
}

function nextPage(tool: HostedTool, args: JsonMap, value: unknown, response: Response, baseUrl: string): JsonMap | null {
  const pagination = tool.response?.pagination;
  if (!pagination) return null;
  const param = pagination.param;
  const cursor = pagination.next ? pointerValue(value, pagination.next) : undefined;
  if (pagination.kind === "link") {
    const link = linkNext(response.headers.get("link"));
    if (!link || !URL.canParse(link, baseUrl)) return null;
    const next = new URL(link, baseUrl);
    const candidates = param ? [param] : [...(tool.params ?? []).filter((item) => item.in === "query").map((item) => item.arg), ...tool.query];
    const found: JsonMap = {};
    for (const arg of candidates) {
      const wire = wireNameOf(tool, arg);
      const current = scalarText(args[arg]);
      const offered = next.searchParams.get(wire);
      if (offered !== null && offered !== current) found[arg] = offered;
    }
    return Object.keys(found).length ? found : null;
  }
  if (!param) return null;
  if (pagination.kind === "cursor") {
    return (typeof cursor === "string" && cursor) || typeof cursor === "number" ? { [param]: cursor } : null;
  }
  if (pagination.next) return typeof cursor === "string" || typeof cursor === "number" ? { [param]: cursor } : null;
  const items = listOf(value, tool.response?.items ?? largestListPointer(value));
  if (!items?.length) return null;
  const current = Number(args[param]);
  if (pagination.kind === "page") return { [param]: Number.isFinite(current) && args[param] !== undefined ? current + 1 : 2 };
  return { [param]: (Number.isFinite(current) ? current : 0) + items.length };
}

function copyPath(source: unknown, segments: string[], target: JsonMap): void {
  const map = asMap(source);
  const key = segments[0]!;
  if (!map || UNSAFE_KEYS.has(key) || !Object.hasOwn(map, key)) return;
  if (segments.length === 1) {
    target[key] = map[key];
    return;
  }
  const child = map[key];
  if (Array.isArray(child)) {
    const existing = Array.isArray(target[key]) ? (target[key] as unknown[]) : [];
    target[key] = child.map((item, index) => {
      if (!asMap(item)) return item;
      const into = asMap(existing[index]) ?? {};
      copyPath(item, segments.slice(1), into);
      return into;
    });
    return;
  }
  if (!asMap(child)) return;
  const into = asMap(target[key]) ?? {};
  copyPath(child, segments.slice(1), into);
  target[key] = into;
}

function picked(item: unknown, paths: string[][]): unknown {
  if (!asMap(item)) return item;
  const out: JsonMap = {};
  for (const segments of paths) copyPath(item, segments, out);
  return out;
}

function replacedAt(document: unknown, pointer: string, value: unknown): unknown {
  const keys = pointer
    .split("/")
    .slice(1)
    .map((raw) => raw.replace(/~1/g, "/").replace(/~0/g, "~"));
  const write = (node: unknown, depth: number): unknown => {
    if (depth === keys.length) return value;
    const key = keys[depth]!;
    if (Array.isArray(node) && /^\d+$/.test(key)) return node.map((item, index) => (index === Number(key) ? write(item, depth + 1) : item));
    const map = asMap(node);
    return map ? { ...map, [key]: write(map[key], depth + 1) } : node;
  };
  return write(document, 0);
}

export function projectAnswer(value: unknown, paths: string[][], itemsPointer?: string): unknown {
  const pointer = itemsPointer ?? (Array.isArray(value) ? undefined : largestListPointer(value));
  const list = listOf(value, pointer);
  if (pointer && list && !itemsPointer && asMap(value)) {
    const top = picked(value, paths) as JsonMap;
    if (Object.keys(top).length) return top;
  }
  if (list && pointer)
    return replacedAt(
      value,
      pointer,
      list.map((item) => picked(item, paths)),
    );
  if (list) return list.map((item) => picked(item, paths));
  return picked(value, paths);
}

type Fitted = { value: unknown; shown: number; total: number } | { value: unknown; shown?: undefined; total?: undefined };

function fitted(value: unknown, itemsPointer: string | undefined, limit: number): Fitted {
  if (JSON.stringify(value).length <= limit) return { value };
  const pointer = Array.isArray(value) ? undefined : (itemsPointer ?? largestListPointer(value));
  const list = listOf(value, pointer);
  if (!list?.length) return { value };
  const at = (count: number) => (pointer ? replacedAt(value, pointer, list.slice(0, count)) : list.slice(0, count));
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(at(middle)).length <= limit) low = middle;
    else high = middle - 1;
  }
  return { value: at(low), shown: low, total: list.length };
}

function parsedJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

type AnswerInput = {
  tool: HostedTool;
  response: Response;
  args: JsonMap;
  fields: string[][] | null;
  redact: (value: string) => string;
  baseUrl: string;
  context: HostedCallContext;
};

function joined(parts: string[]): string {
  return parts.filter(Boolean).join("\n\n");
}

async function binaryAnswer({ tool, response, redact, context }: AnswerInput, type: string): Promise<McpToolOutcome> {
  const length = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > MAX_BINARY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return { text: "The API response was too large.", isError: true };
  }
  const bytes = await readBytes(response, MAX_BINARY_BYTES);
  if (!bytes) return { text: "The API response was too large.", isError: true };
  const empty = tool.response?.outputSchema ? { structured: {} } : {};
  const headerNote = responseHeaderNote(tool, response, redact);
  if (!bytes.byteLength) return { text: joined(["The tool returned no content.", headerNote]), isError: false, ...empty };
  const contentType = type || "application/octet-stream";
  if (!context.files) {
    return {
      text: joined([
        `The API answered with a file (${contentType}, ${bytes.byteLength} bytes). Files are kept only when a signed-in caller runs the tool.`,
        headerNote,
      ]),
      isError: false,
      ...empty,
    };
  }
  const stored = await context.files
    .store({
      filename: storedFilename(tool, response, contentType),
      contentType: STORED_TYPE.test(contentType) ? contentType : "application/octet-stream",
      data: bytes,
    })
    .catch(() => null);
  if (!stored)
    return { text: `The API answered with a file (${contentType}, ${bytes.byteLength} bytes), but it could not be stored.`, isError: true };
  const file = { ...stored, bytes: bytes.byteLength, content_type: contentType };
  return {
    text: joined([JSON.stringify({ file, note: FILE_NOTE }), headerNote]),
    isError: false,
    structured: tool.response?.outputSchema ? {} : { file },
  };
}

async function answer(input: AnswerInput): Promise<McpToolOutcome> {
  const { tool, response, redact } = input;
  const type = mediaTypeOf(response.headers.get("content-type"));
  const kind = answerKind(tool, type);
  if (response.ok && kind === "binary") return binaryAnswer(input, type);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return { text: "The API response was too large.", isError: true };
  }
  if (!response.ok || !tool.response) {
    const text = redact(await readLimited(response, MAX_RESPONSE_BYTES));
    if (!response.ok) return { text: text ? `HTTP ${response.status}: ${text}` : `HTTP ${response.status}`, isError: true };
    return { text: joined([text || "The tool returned no content.", responseHeaderNote(tool, response, redact)]), isError: false };
  }
  const headerNote = responseHeaderNote(tool, response, redact);
  const schema = tool.response.outputSchema;
  const bytes = await readBytes(response, MAX_RESPONSE_BYTES);
  if (!bytes) {
    const note = "[truncated: the answer is larger than 1 MB; ask for fewer fields or a smaller page]";
    return { text: joined([note, headerNote]), isError: false, ...(schema ? { structured: {} } : {}) };
  }
  const raw = redact(bytes.toString("utf8"));
  const looksJson = tool.response.kind !== "text" && /^\s*[[{]/.test(raw);
  const parsed = kind === "json" || looksJson ? parsedJson(raw) : { ok: false as const };
  if (!parsed.ok) {
    const text = raw.length > MAX_TEXT_CHARS ? `${raw.slice(0, MAX_TEXT_CHARS)}\n[truncated]` : raw;
    return { text: joined([text || "The tool returned no content.", headerNote]), isError: false, ...(schema ? { structured: {} } : {}) };
  }
  const itemsPointer = tool.response.items;
  const value = input.fields ? projectAnswer(parsed.value, input.fields, itemsPointer) : parsed.value;
  const shown = fitted(value, itemsPointer, MAX_TEXT_CHARS);
  let text = JSON.stringify(shown.value);
  if (text.length > MAX_TEXT_CHARS) text = `${text.slice(0, MAX_TEXT_CHARS)}\n[truncated]`;
  const notes: string[] = [];
  if (shown.total !== undefined) notes.push(`[showing ${shown.shown} of ${shown.total} items; ask for fewer fields or a smaller page]`);
  const next = nextPage(tool, input.args, parsed.value, response, input.baseUrl);
  if (next) notes.push(`More results: call ${tool.name} again with the same arguments and ${JSON.stringify(next)}.`);
  if (headerNote) notes.push(headerNote);
  const candidate = schema ? hostedStructured(shown.value) : asMap(shown.value);
  const structured = candidate && JSON.stringify(candidate).length <= MAX_STRUCTURED_CHARS ? candidate : schema ? {} : null;
  return { text: joined([text, ...notes]), isError: false, ...(structured ? { structured } : {}) };
}

type Sent = { response: Response; tokens: string[] };

async function sendOnce(
  built: Composed,
  auth: McpHostedAuth,
  session: HostedSessionApplied | null,
  fetchImpl: McpFetch,
  signal: AbortSignal,
): Promise<Response> {
  const target = new URL(built.url);
  for (const [name, value] of Object.entries(auth.query)) target.searchParams.set(name, value);
  const headers = { ...built.headers };
  for (const [name, value] of Object.entries(auth.headers)) putHeader(headers, name, value);
  const cookies = [...built.cookies];
  if (session) {
    for (const [name, value] of Object.entries(session.headers)) putHeader(headers, name, value);
    for (const [name, value] of Object.entries(session.query)) target.searchParams.set(name, value);
    cookies.push(...session.cookies);
  }
  if (cookies.length) putHeader(headers, "Cookie", cookies.join("; "));
  const body = built.body;
  if (body?.bytes) putHeader(headers, "Content-Length", String(body.bytes.byteLength));
  else if (body?.text !== undefined && !hasHeader(headers, "Content-Length"))
    putHeader(headers, "Content-Length", String(Buffer.byteLength(body.text, "utf8")));
  return fetchImpl(target.toString(), {
    method: built.method,
    headers,
    ...(body?.bytes ? { bytes: body.bytes } : body?.text !== undefined ? { body: body.text } : {}),
    signal,
  });
}

async function sendHosted(
  baseUrl: string,
  internal: boolean,
  spec: Pick<HostedSpec, "session">,
  built: Composed,
  auth: McpHostedAuth,
  fetchImpl: McpFetch,
  signal: AbortSignal,
): Promise<Sent> {
  const session = spec.session && auth.login ? spec.session : null;
  if (!session || !auth.login) return { response: await sendOnce(built, auth, null, fetchImpl, signal), tokens: [] };
  let tokens = await hostedSessionTokens(baseUrl, internal, session, auth.login, fetchImpl, signal);
  let response = await sendOnce(built, auth, applySession(session, tokens), fetchImpl, signal);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    forgetHostedSession(auth.login.key);
    tokens = await hostedSessionTokens(baseUrl, internal, session, auth.login, fetchImpl, signal, true);
    response = await sendOnce(built, auth, applySession(session, tokens), fetchImpl, signal);
  }
  return { response, tokens: Object.values(tokens) };
}

async function hubFilesFor(tool: HostedTool, args: JsonMap, context: HostedCallContext): Promise<Map<string, HostedFilePart> | string> {
  const ids = hostedFileIds(tool, args);
  const files = new Map<string, HostedFilePart>();
  if (!ids.length) return files;
  if (!context.files) return "Hub files cannot be read for this call. Pass the file content as base64 data.";
  for (const id of ids) {
    const part = await context.files.read(id);
    if (!part) return "File not found.";
    if (part.data.byteLength > MAX_BODY_BYTES) return "The request body is too large.";
    files.set(id, part);
  }
  return files;
}

export type HostedSent = { response: Response; redact: (value: string) => string } | { error: string };

export async function sendHostedTool(
  baseUrl: string,
  internal: boolean,
  spec: HostedSpec,
  tool: HostedTool,
  args: JsonMap,
  signal: AbortSignal,
  fetchImpl: McpFetch,
  auth: McpHostedAuth,
): Promise<HostedSent> {
  const built = composed(baseUrl, spec, tool, withoutProjection(tool, args).args, { hubFiles: new Map(), preview: false });
  if ("error" in built) return built;
  const verdict = checkServerUrl(built.url.toString(), internal);
  if (!verdict.ok) return { error: verdict.code };
  try {
    const sent = await sendHosted(baseUrl, internal, spec, built, auth, fetchImpl, signal);
    return { response: sent.response, redact: (value) => withoutSecrets(value, auth, sent.tokens) };
  } catch (err) {
    return { error: hostedErrorCode(err) };
  }
}

export async function probeHostedTool(
  baseUrl: string,
  internal: boolean,
  spec: HostedSpec,
  tool: HostedTool,
  args: JsonMap,
  signal: AbortSignal,
  fetchImpl: McpFetch,
  auth: McpHostedAuth,
): Promise<{ status: number } | { error: string }> {
  const sent = await sendHostedTool(baseUrl, internal, spec, tool, args, signal, fetchImpl, auth);
  if ("error" in sent) return sent;
  await sent.response.body?.cancel().catch(() => undefined);
  return { status: sent.response.status };
}

export async function callHosted(
  baseUrl: string,
  internal: boolean,
  spec: HostedSpec,
  toolName: string,
  args: JsonMap,
  caller: AbortSignal,
  fetchImpl: McpFetch,
  auth: McpHostedAuth,
  context: HostedCallContext = {},
): Promise<McpToolOutcome> {
  const tool = spec.tools.find((item) => item.name === toolName);
  if (!tool) return { text: "This tool is no longer available.", isError: true };
  const { args: callArgs, fields } = withoutProjection(tool, args);
  let tokens: string[] = [];
  const redact = (value: string) => withoutSecrets(value, auth, tokens);
  try {
    const hubFiles = await hubFilesFor(tool, callArgs, context);
    if (typeof hubFiles === "string") return { text: hubFiles, isError: true };
    const built = composed(baseUrl, spec, tool, callArgs, { hubFiles, preview: false });
    if ("error" in built) return { text: built.error, isError: true };
    const verdict = checkServerUrl(built.url.toString(), internal);
    if (!verdict.ok) return { text: verdict.code, isError: true };
    const signal = AbortSignal.any([caller, AbortSignal.timeout(HOSTED_TIMEOUT_MS)]);
    const sent = await sendHosted(baseUrl, internal, spec, built, auth, fetchImpl, signal);
    tokens = sent.tokens;
    return await answer({ tool, response: sent.response, args: callArgs, fields, redact, baseUrl, context });
  } catch (err) {
    return { text: hostedErrorCode(err), isError: true };
  }
}
