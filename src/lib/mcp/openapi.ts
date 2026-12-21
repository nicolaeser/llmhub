import { parse as parseYaml } from "yaml";
import { classifySideEffect } from "@/lib/integrations/ingest";
import { convertApiDocument } from "@/lib/mcp/api-formats";
import { normalizeBaseUrl, rebaseTools } from "@/lib/mcp/base-url";
import { cleanParamName, cleanToolName, HOSTED_FILE_SCHEMA, mergeTools } from "@/lib/mcp/hosted";
import { parseJsonOrNull } from "@/lib/utils/json";
import {
  authNameValid,
  HOSTED_ARG_HEADER_BLOCKLIST,
  HOSTED_PAGINATION_KINDS,
  hostedSpecFieldsSchema,
  hostedToolSchema,
  MAX_HOSTED_EXAMPLES,
  MAX_HOSTED_PARAMS,
  MCP_ACTIONS,
} from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type {
  HostedBody,
  HostedBodyEncoding,
  HostedPagination,
  HostedParam,
  HostedParamLocation,
  HostedQueryStyle,
  HostedResponse,
  HostedSpec,
  HostedTool,
  McpApiAddress,
  McpDraftServer,
  McpOpenApiImport,
  McpToolAction,
} from "@/types/mcp";

export type ApiDocuments = ReadonlyMap<string, JsonMap | string>;

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const SCHEMA_DEPTHS = [4, 2, 1, 0] as const;
const OUTPUT_DEPTHS = [4, 3, 2, 1] as const;
const VIEW_DEPTH = 3;
const MAX_SCHEMA_CHARS = 30_000;
const MAX_OUTPUT_CHARS = 12_000;
const MAX_OPERATIONS = 1_000;
const MAX_ENUM = 50;
const MAX_FIELD_TEXT = 300;
const MAX_REF_HOPS = 16;
const MAX_VARIANTS = 4;
const MAX_DISCRIMINATED = 20;
const MAX_UNION_CHARS = 2_000;
const MAX_SCHEMA_EXAMPLE_CHARS = 200;
const MAX_EXAMPLE_CHARS = 2_000;
const MAX_FIXED_CHARS = 20_000;
const MAX_EXTERNAL_DOCUMENTS = 50;
const MAX_REWRITE_DEPTH = 200;
const MAX_STATIC_HEADER = 1_000;
const MAX_RESPONSE_HEADERS = 10;
const EXTERNAL_KEY = "x-llmhub-external";
const ARG_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const WIRE_NAME = /^[A-Za-z0-9_.\-[\]$@:]{1,128}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const MEDIA_TYPE = /^[A-Za-z0-9!#$&^_.+-]{1,64}\/[A-Za-z0-9!#$&^_.+*-]{1,64}(?:\s*;\s*[A-Za-z0-9_-]{1,32}=[A-Za-z0-9_.+-]{1,64})*$/;
const JSON_POINTER = /^(?:\/[^/]{0,128}){0,16}$/;
const KEPT_KEYS = [
  "format",
  "default",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "nullable",
  "uniqueItems",
  "multipleOf",
  "const",
  "contentEncoding",
  "contentMediaType",
] as const;
const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const TYPE_ALIASES: Record<string, { type: string; format?: string }> = {
  datetime: { type: "string", format: "date-time" },
  "date-time": { type: "string", format: "date-time" },
  timestamp: { type: "string", format: "date-time" },
  date: { type: "string", format: "date" },
  time: { type: "string", format: "time" },
  text: { type: "string" },
  file: { type: "string" },
  int: { type: "integer" },
  long: { type: "integer" },
  float: { type: "number" },
  double: { type: "number" },
  decimal: { type: "number" },
  bool: { type: "boolean" },
};
const RPC_SEGMENTS = new Set(["do", "function", "functions", "rpc", "call"]);
const ACTION_WORDS = new Set([
  "search",
  "find",
  "list",
  "get",
  "view",
  "show",
  "lookup",
  "query",
  "count",
  "check",
  "export",
  "download",
  "create",
  "add",
  "new",
  "insert",
  "update",
  "edit",
  "set",
  "save",
  "upsert",
  "patch",
  "replace",
  "delete",
  "remove",
  "clear",
  "purge",
  "archive",
  "start",
  "stop",
  "lock",
  "unlock",
  "mark",
  "upload",
  "import",
  "send",
  "close",
  "open",
  "cancel",
  "approve",
  "reject",
  "assign",
  "move",
  "copy",
  "merge",
  "sync",
  "reset",
]);
const READ_WORDS = new Set(["get", "search", "find", "list", "lookup", "query", "count", "check", "validate", "verify"]);
const LOOKUP_WORD = /^(?:view|get|find|search|show|list)by/;
const MIN_ENTITY_FIELDS = 3;
const MIN_ENVELOPE_SAMPLES = 3;
const PRIVATE_HOST = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;
const LOCATIONS: readonly HostedParamLocation[] = ["path", "query", "header", "cookie"];
const SKIPPED_HEADERS = new Set([
  ...HOSTED_ARG_HEADER_BLOCKLIST,
  "accept",
  "accept-encoding",
  "authorization",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "keep-alive",
  "mcp-protocol-version",
  "mcp-session-id",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
]);
const ENCODING_RANK: Record<HostedBodyEncoding, number> = { json: 0, form: 1, multipart: 2, xml: 3, text: 4, binary: 5 };
const DEFAULT_MEDIA: Record<HostedBodyEncoding, string> = {
  json: "application/json",
  form: "application/x-www-form-urlencoded",
  multipart: "multipart/form-data",
  xml: "application/xml",
  text: "text/plain",
  binary: "application/octet-stream",
};
const RESPONSE_HEADERS = new Set(["location", "link", "x-total-count", "x-total", "x-next-page", "x-next-cursor", "x-has-more"]);
const LIST_FIELDS = [
  "data",
  "items",
  "results",
  "records",
  "entries",
  "values",
  "value",
  "list",
  "rows",
  "hits",
  "objects",
  "resources",
  "elements",
  "content",
  "nodes",
  "edges",
  "collection",
  "members",
];
const LIST_WRAPPERS = ["data", "result", "response", "hits", "page"];
const CURSOR_PARAM =
  /^(?:cursor|after|page_?token|next_?token|next_?page_?token|starting_?after|continuation(?:_?token)?|marker|scroll_?id|start_?cursor|page_?cursor|next_?cursor)$/i;
const PAGE_PARAM = /^(?:page|page_?number|page_?no|page_?num|page_?index)$/i;
const OFFSET_PARAM = /^(?:offset|skip|start|start_?index|first_?result|\$skip)$/i;
const CURSOR_FIELD =
  /^(?:next_?cursor|cursor|next_?page_?token|next_?token|continuation(?:_?token)?|end_?cursor|next_?marker|after|scroll_?id|next_?key|last_?evaluated_?key)$/i;
const NEXT_LINK_FIELD = /^(?:next|next_?url|next_?link|next_?page_?url|next_?href|@?odata\.next_?link)$/i;

type Trail = ReadonlySet<string>;

type Mode = "input" | "output";

type BodyChoice = {
  media: string;
  encoding: HostedBodyEncoding;
  schema: unknown;
  required: boolean;
  examples: unknown[];
};

type Spec = {
  root: JsonMap;
  prefix: string;
  envelope: ReadonlySet<string>;
  entities: ReadonlyMap<string, { schema: unknown; source: string }>;
  credentials: ReadonlySet<string>;
};

type Draft = { tool: HostedTool; tag: string };

type ParamPlan = {
  properties: JsonMap;
  required: Set<string>;
  params: HostedParam[];
  mapped: boolean;
  query: string[];
  headers: Record<string, string>;
  queryArgs: Map<string, string>;
  examples: { arg: string; values: unknown[] }[];
};

type BodyPlan = {
  properties: JsonMap;
  required: string[];
  open: boolean;
  unlisted: boolean;
  borrowed: string;
  body?: HostedBody;
  examples: JsonMap[];
};

type Input = {
  inputSchema: JsonMap;
  query: string[];
  open: boolean;
  borrowed: string;
  params?: HostedParam[];
  headers?: Record<string, string>;
  body?: HostedBody;
  plan: ParamPlan;
  bodyPlan: BodyPlan | null;
};

type Operation = {
  verb: (typeof METHODS)[number];
  path: string;
  hint: string;
  pathItem: JsonMap;
  operation: JsonMap;
};

type Auth = { auth: Pick<McpDraftServer, "authType" | "authHeader">; notes: string[]; credentials: Set<string> };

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
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function size(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function yamlOrNull(source: string): unknown {
  try {
    return parseYaml(source, { maxAliasCount: 100 });
  } catch {
    return null;
  }
}

export function readApiDocument(docs: string): JsonMap | null {
  const fenced = docs.trim().match(/^```[A-Za-z]*\s*\n([\s\S]*?)\n?```$/);
  const source = (fenced?.[1] ?? docs).trim();
  const value = source.startsWith("{") ? parseJsonOrNull(source) : /^(?:openapi|swagger)\s*:/m.test(source) ? yamlOrNull(source) : null;
  const root = asMap(value);
  if (!root || !asMap(root.paths) || (typeof root.openapi !== "string" && root.swagger === undefined)) {
    return convertApiDocument(source);
  }
  return root;
}

function parseFragment(source: string): unknown {
  const trimmed = source.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("{") || trimmed.startsWith("[") ? parseJsonOrNull(trimmed) : yamlOrNull(trimmed);
}

function documentKey(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = "";
  return copy.href;
}

function sameSite(a: URL, b: URL): boolean {
  const web = (url: URL) => url.protocol === "https:" || url.protocol === "http:";
  if (web(a) && web(b)) return a.hostname.toLowerCase() === b.hostname.toLowerCase();
  return a.protocol === b.protocol && a.host === b.host;
}

function fragmentOf(url: URL): string | null {
  if (!url.hash || url.hash === "#") return "";
  let fragment: string;
  try {
    fragment = decodeURIComponent(url.hash.slice(1));
  } catch {
    return null;
  }
  return fragment.startsWith("/") ? fragment : null;
}

function bundle(root: JsonMap, documentUrl: string, documents: ApiDocuments | undefined): JsonMap {
  if (!documents?.size) return root;
  const base = URL.canParse(documentUrl) ? new URL(documentUrl) : new URL("file:///openapi.json");
  const rootKey = documentKey(base);
  const lookup = new Map<string, JsonMap | string>();
  for (const [key, value] of documents) {
    const url = URL.canParse(key, base) ? new URL(key, base) : null;
    if (url) lookup.set(documentKey(url), value);
  }
  const slots = new Map<string, number>();
  const external: unknown[] = [];

  const slot = (key: string, url: URL): number | null => {
    const known = slots.get(key);
    if (known !== undefined) return known;
    if (external.length >= MAX_EXTERNAL_DOCUMENTS) return null;
    const raw = lookup.get(key);
    const value = typeof raw === "string" ? parseFragment(raw) : raw;
    if (!value || typeof value !== "object") return null;
    const index = external.length;
    slots.set(key, index);
    external.push(null);
    external[index] = rewrite(value, url, `#/${EXTERNAL_KEY}/${index}`, 0);
    return index;
  };

  const target = (ref: string, from: URL, local: string): string | null => {
    if (ref.startsWith("#")) return `${local}${ref.slice(1)}`;
    if (!URL.canParse(ref, from)) return null;
    const url = new URL(ref, from);
    if (!sameSite(url, base)) return null;
    const fragment = fragmentOf(url);
    if (fragment === null) return null;
    const key = documentKey(url);
    if (key === rootKey) return `#${fragment}`;
    const index = slot(key, url);
    return index === null ? null : `#/${EXTERNAL_KEY}/${index}${fragment}`;
  };

  function rewrite(value: unknown, from: URL, local: string, depth: number): unknown {
    if (depth > MAX_REWRITE_DEPTH || !value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => rewrite(item, from, local, depth + 1));
    const out: JsonMap = {};
    for (const [key, item] of Object.entries(value as JsonMap)) {
      if (key === "$ref" && typeof item === "string") {
        out.$ref = target(item, from, local) ?? item;
        continue;
      }
      out[key] = rewrite(item, from, local, depth + 1);
    }
    return out;
  }

  const rewritten = rewrite(root, base, "#", 0) as JsonMap;
  return external.length ? { ...rewritten, [EXTERNAL_KEY]: external } : rewritten;
}

function pointer(root: JsonMap, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    node = Array.isArray(node) ? node[Number(key)] : asMap(node)?.[key];
    if (node === undefined) return undefined;
  }
  return node;
}

function deref(root: JsonMap, value: unknown, trail: Trail): { node: JsonMap | null; trail: Trail } {
  let node = asMap(value);
  let seen = trail;
  for (let hop = 0; node && typeof node.$ref === "string"; hop += 1) {
    const ref = node.$ref;
    if (hop >= MAX_REF_HOPS || seen.has(ref)) return { node: null, trail: seen };
    seen = new Set([...seen, ref]);
    node = asMap(pointer(root, ref));
  }
  return { node, trail: seen };
}

function flatten(root: JsonMap, node: JsonMap, trail: Trail): JsonMap {
  if (!Array.isArray(node.allOf)) return node;
  const properties: JsonMap = { ...(asMap(node.properties) ?? {}) };
  const required = new Set(names(node.required));
  let type = node.type;
  let description = text(node.description);
  for (const part of node.allOf) {
    const resolved = deref(root, part, trail);
    if (!resolved.node) continue;
    const inner = flatten(root, resolved.node, resolved.trail);
    Object.assign(properties, asMap(inner.properties) ?? {});
    for (const name of names(inner.required)) required.add(name);
    type ??= inner.type;
    description ||= text(inner.description);
  }
  const merged: JsonMap = { ...node, properties, required: [...required] };
  delete merged.allOf;
  if (type !== undefined) merged.type = type;
  if (description) merged.description = description;
  return merged;
}

function smallValues(values: unknown[], limit: number): unknown[] {
  return values.filter((value) => value !== undefined && size(value) <= limit).slice(0, MAX_HOSTED_EXAMPLES);
}

function exampleValues(root: JsonMap, node: JsonMap | null, limit = MAX_EXAMPLE_CHARS): unknown[] {
  if (!node) return [];
  const values: unknown[] = [];
  if (node.example !== undefined) values.push(node.example);
  if (node["x-example"] !== undefined) values.push(node["x-example"]);
  if (Array.isArray(node.examples)) values.push(...node.examples);
  else {
    for (const entry of Object.values(asMap(node.examples) ?? {})) {
      const example = deref(root, entry, new Set()).node;
      if (example && example.value !== undefined) values.push(example.value);
    }
  }
  return smallValues(values, limit);
}

function isArrayType(value: unknown): boolean {
  return value === "array" || (Array.isArray(value) && value.includes("array"));
}

function isObjectSchema(schema: JsonMap): boolean {
  return schema.type === "object" || Boolean(asMap(schema.properties));
}

function mergedObject(variants: JsonMap[]): JsonMap | null {
  if (!variants.length || !variants.every(isObjectSchema)) return null;
  const properties: JsonMap = {};
  for (const variant of variants) {
    for (const [name, field] of Object.entries(asMap(variant.properties) ?? {})) {
      if (!(name in properties)) properties[name] = field;
    }
  }
  return { type: "object", properties };
}

function variantValue(root: JsonMap, variant: unknown, compacted: JsonMap, property: string, mapping: JsonMap): string {
  const ref = text(asMap(variant)?.$ref);
  const mapped = ref ? Object.entries(mapping).find(([, target]) => target === ref)?.[0] : undefined;
  if (mapped) return mapped;
  const field = asMap(asMap(compacted.properties)?.[property]);
  if (typeof field?.const === "string") return field.const;
  if (Array.isArray(field?.enum) && field.enum.length === 1 && typeof field.enum[0] === "string") return field.enum[0];
  const raw = deref(root, variant, new Set()).node;
  const title = text(raw?.title);
  return ref ? (ref.split("/").pop() ?? "") : title;
}

function discriminated(
  root: JsonMap,
  list: unknown[],
  discriminator: JsonMap,
  property: string,
  depth: number,
  trail: Trail,
  mode: Mode,
): { schema: JsonMap; note: string } {
  const mapping = asMap(discriminator.mapping) ?? {};
  const values = new Set<string>(Object.keys(mapping));
  const properties: JsonMap = {};
  const notes: string[] = [];
  let everyRequires = true;
  for (const variant of list.slice(0, MAX_DISCRIMINATED)) {
    const compacted = compact(root, variant, depth, trail, mode);
    const fields = asMap(compacted.properties) ?? {};
    const value = variantValue(root, variant, compacted, property, mapping);
    if (value) values.add(value);
    for (const [name, field] of Object.entries(fields)) {
      if (!(name in properties)) properties[name] = field;
    }
    if (!names(compacted.required).includes(property)) everyRequires = false;
    const own = Object.keys(fields)
      .filter((name) => name !== property)
      .slice(0, 12);
    if (value) notes.push(own.length ? `${value} (${own.join(", ")})` : value);
  }
  const tag: JsonMap = { ...(asMap(properties[property]) ?? {}), type: "string" };
  delete tag.const;
  if (values.size) tag.enum = [...values].slice(0, MAX_ENUM);
  properties[property] = tag;
  const schema: JsonMap = { type: "object", properties };
  if (everyRequires && mode === "input") schema.required = [property];
  const note = notes.length ? `Set ${property} to pick the variant: ${notes.join("; ")}.` : "";
  return { schema, note };
}

function unionOf(root: JsonMap, node: JsonMap, depth: number, trail: Trail, mode: Mode): { schema: JsonMap; note: string } | null {
  const list = [node.oneOf, node.anyOf].find(Array.isArray) as unknown[] | undefined;
  if (!list?.length) return null;
  const discriminator = asMap(node.discriminator);
  const property = text(discriminator?.propertyName);
  if (discriminator && property) return discriminated(root, list, discriminator, property, depth, trail, mode);
  const variants = list.slice(0, MAX_VARIANTS + 1).map((variant) => compact(root, variant, depth, trail, mode));
  if (mode === "output") return { schema: mergedObject(variants) ?? {}, note: "" };
  const kept: JsonMap[] = [];
  const seen = new Set<string>();
  for (const variant of variants) {
    const key = JSON.stringify(variant);
    if (!Object.keys(variant).length || seen.has(key)) continue;
    seen.add(key);
    kept.push(variant);
  }
  if (list.length <= MAX_VARIANTS && kept.length > 1 && size(kept) <= MAX_UNION_CHARS) return { schema: { anyOf: kept }, note: "" };
  return { schema: variants[0] ?? {}, note: "" };
}

function nullableOutput(out: JsonMap): void {
  if (out.nullable !== true) return;
  delete out.nullable;
  if (typeof out.type === "string") out.type = [out.type, "null"];
}

function compact(root: JsonMap, value: unknown, depth: number, trail: Trail, mode: Mode = "input"): JsonMap {
  const resolved = deref(root, value, trail);
  if (!resolved.node) return {};
  const node = flatten(root, resolved.node, resolved.trail);
  const unionable = (!node.type && !node.properties) || Boolean(asMap(node.discriminator));
  const union = unionable ? unionOf(root, node, depth, resolved.trail, mode) : null;
  const out: JsonMap = union ? { ...union.schema } : {};
  Object.assign(out, typeFields(node.type));
  if (mode === "input") {
    for (const key of KEPT_KEYS) {
      if (node[key] !== undefined) out[key] = node[key];
    }
  } else if (node.nullable === true) {
    out.nullable = true;
  }
  const description = [text(node.description) || text(node.title), union?.note ?? ""].filter(Boolean).join(" ");
  if (description) out.description = clip(description, MAX_FIELD_TEXT);
  if (mode === "input") {
    if (Array.isArray(node.enum)) out.enum = node.enum.slice(0, MAX_ENUM);
    const examples = exampleValues(
      root,
      { example: node.example, examples: Array.isArray(node.examples) ? node.examples : undefined },
      MAX_SCHEMA_EXAMPLE_CHARS,
    );
    if (examples.length) out.examples = examples;
  }
  const properties = asMap(node.properties);
  if (properties) {
    out.type ??= "object";
    if (depth > 0) {
      const kept: JsonMap = { ...(asMap(out.properties) ?? {}) };
      for (const [name, property] of Object.entries(properties)) {
        const field = deref(root, property, resolved.trail).node;
        if (mode === "input" && field?.readOnly === true) continue;
        if (mode === "output" && field?.writeOnly === true) continue;
        kept[name] = compact(root, property, depth - 1, resolved.trail, mode);
      }
      out.properties = kept;
      if (mode === "input") {
        const required = [...new Set([...names(out.required), ...names(node.required)])].filter((name) => name in kept);
        if (required.length) out.required = required;
        else delete out.required;
      }
    }
  }
  const extra = node.additionalProperties;
  if (asMap(extra)) out.additionalProperties = depth > 0 ? compact(root, extra, depth - 1, resolved.trail, mode) : {};
  else if (typeof extra === "boolean" && (mode === "input" || extra)) out.additionalProperties = extra;
  if (node.items !== undefined && depth > 0) out.items = compact(root, node.items, depth - 1, resolved.trail, mode);
  if (isArrayType(out.type) && out.items === undefined) out.items = {};
  if (mode === "output") nullableOutput(out);
  return out;
}

function typeFields(value: unknown): JsonMap {
  if (Array.isArray(value)) {
    const kept = value.filter((item): item is string => typeof item === "string" && JSON_TYPES.has(item));
    return kept.length ? { type: kept.length === 1 ? kept[0] : kept } : {};
  }
  if (typeof value !== "string") return {};
  const name = value.trim().toLowerCase();
  if (JSON_TYPES.has(name)) return { type: name };
  const alias = TYPE_ALIASES[name];
  return alias ? { ...alias } : {};
}

function parametersOf(root: JsonMap, pathItem: JsonMap, operation: JsonMap): JsonMap[] {
  const merged = new Map<string, JsonMap>();
  for (const list of [pathItem.parameters, operation.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const parameter = deref(root, item, new Set()).node;
      if (!parameter || !text(parameter.name) || !text(parameter.in)) continue;
      const place = text(parameter.in);
      merged.set(`${place}:${place === "header" ? text(parameter.name).toLowerCase() : text(parameter.name)}`, parameter);
    }
  }
  return [...merged.values()];
}

function encodingOf(media: string): HostedBodyEncoding {
  const type = media.split(";")[0]!.trim().toLowerCase();
  if (type === "*/*" || type.includes("json")) return "json";
  if (type === "application/x-www-form-urlencoded") return "form";
  if (type.startsWith("multipart/")) return "multipart";
  if (type === "application/xml" || type === "text/xml" || type.endsWith("+xml")) return "xml";
  if (type.startsWith("text/")) return "text";
  return "binary";
}

function pickMedia(types: string[]): string | null {
  let best: string | null = null;
  for (const type of types) {
    if (!type.trim()) continue;
    if (best === null) {
      best = type;
      continue;
    }
    const rank = ENCODING_RANK[encodingOf(type)];
    const bestRank = ENCODING_RANK[encodingOf(best)];
    if (rank < bestRank || (rank === bestRank && rank === 0 && type.split(";")[0]!.trim().toLowerCase() === "application/json")) best = type;
  }
  return best;
}

function consumesOf(root: JsonMap, operation: JsonMap, key: "consumes" | "produces"): string[] {
  const own = names(operation[key]);
  return own.length ? own : names(root[key]);
}

function bodyOf(root: JsonMap, operation: JsonMap, parameters: JsonMap[]): BodyChoice | null {
  const requestBody = deref(root, operation.requestBody, new Set()).node;
  const content = asMap(requestBody?.content);
  if (content) {
    const media = pickMedia(Object.keys(content));
    if (!media) return null;
    const entry = asMap(content[media]) ?? {};
    const encoding = encodingOf(media);
    const raw = encoding === "xml" || encoding === "text" || encoding === "binary";
    if (!entry.schema && !raw) return null;
    const examples = exampleValues(root, entry);
    return {
      media,
      encoding,
      schema: entry.schema,
      required: requestBody?.required === true,
      examples: examples.length ? examples : exampleValues(root, deref(root, entry.schema, new Set()).node),
    };
  }
  const consumes = consumesOf(root, operation, "consumes");
  const legacy = parameters.find((parameter) => parameter.in === "body");
  if (legacy?.schema) {
    const media = pickMedia(consumes) ?? "application/json";
    return {
      media,
      encoding: encodingOf(media),
      schema: legacy.schema,
      required: legacy.required === true,
      examples: exampleValues(root, deref(root, legacy.schema, new Set()).node),
    };
  }
  const form = parameters.filter((parameter) => parameter.in === "formData");
  if (!form.length) return null;
  const multipart = form.some((parameter) => text(parameter.type) === "file") || consumes.some((media) => /multipart/i.test(media));
  const media = multipart ? "multipart/form-data" : "application/x-www-form-urlencoded";
  const properties = Object.fromEntries(form.map((parameter) => [text(parameter.name), parameter]));
  const required = form.filter((parameter) => parameter.required === true).map((parameter) => text(parameter.name));
  return {
    media,
    encoding: multipart ? "multipart" : "form",
    schema: { type: "object", properties, required },
    required: required.length > 0,
    examples: [],
  };
}

function refOf(value: unknown): string {
  const node = asMap(value);
  if (!node) return "";
  if (typeof node.$ref === "string") return node.$ref;
  return typeof asMap(node.items)?.$ref === "string" ? String(asMap(node.items)!.$ref) : "";
}

function successResponse(root: JsonMap, operation: JsonMap): JsonMap | null {
  const responses = asMap(operation.responses) ?? {};
  const codes = Object.keys(responses);
  const exact = codes.filter((key) => /^2\d\d$/.test(key)).sort();
  const code = exact[0] ?? codes.find((key) => /^2xx$/i.test(key)) ?? (responses.default ? "default" : undefined);
  return code ? deref(root, responses[code], new Set()).node : null;
}

function successSchema(root: JsonMap, operation: JsonMap): unknown {
  const response = successResponse(root, operation);
  if (!response) return undefined;
  const content = asMap(response.content);
  if (!content) return response.schema;
  const type = Object.keys(content).find((key) => /json/i.test(key)) ?? (content["*/*"] ? "*/*" : undefined);
  return type ? asMap(content[type])?.schema : undefined;
}

function entityOf(root: JsonMap, schema: unknown): JsonMap | null {
  const resolved = deref(root, schema, new Set());
  if (!resolved.node) return null;
  const node = flatten(root, resolved.node, resolved.trail);
  if (asMap(node.properties)) return node;
  const items = deref(root, node.items, resolved.trail).node;
  return items && asMap(items.properties) ? flatten(root, items, resolved.trail) : null;
}

function fieldNames(root: JsonMap, schema: unknown): string[] {
  return Object.keys(asMap(entityOf(root, schema)?.properties) ?? {});
}

function splitPath(path: string): string[] {
  return path.split("/").filter(Boolean);
}

function isParam(segment: string): boolean {
  return /^\{[^{}]*\}$/.test(segment);
}

function commonPrefix(paths: string[]): string {
  if (paths.length < 2) return "";
  const lists = paths.map(splitPath);
  const shared: string[] = [];
  for (let at = 0; ; at += 1) {
    const segment = lists[0]![at];
    if (!segment || isParam(segment)) break;
    if (!lists.every((list) => list[at] === segment && list.length > at + 1)) break;
    shared.push(segment);
  }
  return shared.length ? `/${shared.join("/")}` : "";
}

function snake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function asciiSlug(value: string): string {
  return snake(value.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/ß/g, "ss"));
}

function resourceOf(path: string, prefix: string): string {
  const first = splitPath(path.slice(prefix.length)).find((segment) => !isParam(segment));
  return first && !RPC_SEGMENTS.has(first.toLowerCase()) ? first.toLowerCase() : "";
}

function isRpc(path: string, prefix: string): boolean {
  return splitPath(path.slice(prefix.length)).some((segment) => RPC_SEGMENTS.has(segment.toLowerCase()));
}

function operationName(verb: (typeof METHODS)[number], path: string, prefix: string): string {
  const kept: string[] = [];
  let byId = false;
  for (const segment of splitPath(path.slice(prefix.length))) {
    if (isParam(segment)) {
      byId = true;
      if (kept.length && snake(kept[kept.length - 1]!) === snake(segment.slice(1, -1))) kept.pop();
      continue;
    }
    if (RPC_SEGMENTS.has(segment.toLowerCase()) || /^\d+$/.test(segment)) continue;
    kept.push(segment);
  }
  const base = kept.map(snake).filter(Boolean).join("_");
  if (!base) return "";
  const named = base.split("_").some((word) => ACTION_WORDS.has(word) || LOOKUP_WORD.test(word));
  if (named || isRpc(path, prefix)) return cleanToolName(base);
  const action = { get: byId ? "get" : "list", post: "create", put: "update", patch: "update", delete: "delete" }[verb];
  return cleanToolName(`${action}_${base}`);
}

function firstSentence(value: string): string {
  const match = /^([\s\S]+?[.!?])(?:\s|$)/.exec(value);
  return (match?.[1] ?? value).trim();
}

function envelopeOf(root: JsonMap, operations: Operation[]): Set<string> {
  const samples = operations
    .filter(({ verb }) => verb === "post" || verb === "put" || verb === "patch")
    .map(({ operation }) => fieldNames(root, successSchema(root, operation)))
    .filter((fields) => fields.length > 0);
  if (samples.length < MIN_ENVELOPE_SAMPLES) return new Set();
  return new Set(samples[0]!.filter((name) => samples.every((fields) => fields.includes(name))));
}

function entitiesOf(root: JsonMap, prefix: string, operations: Operation[]): Map<string, { schema: unknown; source: string }> {
  const entities = new Map<string, { schema: unknown; source: string }>();
  for (const { verb, path, operation } of operations) {
    if (verb !== "get" || splitPath(path).some(isParam) || isRpc(path, prefix)) continue;
    const resource = resourceOf(path, prefix);
    if (!resource || entities.has(resource)) continue;
    const schema = successSchema(root, operation);
    if (fieldNames(root, schema).length >= MIN_ENTITY_FIELDS) entities.set(resource, { schema, source: path });
  }
  return entities;
}

function argName(wire: string, location: string, taken: ReadonlySet<string>, preferred = ""): string | null {
  const candidates = [preferred, cleanParamName(wire), cleanParamName(`${location}_${wire}`)];
  for (const candidate of candidates) {
    if (candidate && ARG_NAME.test(candidate) && !taken.has(candidate)) return candidate;
  }
  const base = cleanParamName(`${location}_${wire}`).slice(0, 60);
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${base}_${suffix}`;
    if (ARG_NAME.test(candidate) && !taken.has(candidate)) return candidate;
  }
  return null;
}

function controlFree(value: string): boolean {
  return ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function singleValue(root: JsonMap, parameter: JsonMap): string | null {
  const schema = deref(root, parameter.schema, new Set()).node ?? parameter;
  const values = schema.const !== undefined ? [schema.const] : Array.isArray(schema.enum) && schema.enum.length === 1 ? schema.enum : [];
  const value = values[0];
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
  const header = String(value);
  return header.length <= MAX_STATIC_HEADER && controlFree(header) ? header : null;
}

function jsonContentSchema(parameter: JsonMap): unknown {
  const content = asMap(parameter.content);
  if (!content) return undefined;
  const media = Object.keys(content).find((key) => /json/i.test(key)) ?? Object.keys(content)[0];
  return media ? (asMap(content[media])?.schema ?? {}) : undefined;
}

function queryStyle(parameter: JsonMap): { style?: HostedQueryStyle; explode?: boolean } {
  if (jsonContentSchema(parameter) !== undefined) return { style: "json" };
  const format = text(parameter.collectionFormat).toLowerCase();
  if (format || (parameter.type === "array" && parameter.schema === undefined)) {
    if (format === "multi") return {};
    if (format === "ssv") return { style: "spaceDelimited", explode: false };
    if (format === "pipes") return { style: "pipeDelimited", explode: false };
    return { explode: false };
  }
  const style = text(parameter.style);
  const explode = typeof parameter.explode === "boolean" ? parameter.explode : undefined;
  if (style === "spaceDelimited" || style === "pipeDelimited") return { style, explode: explode ?? false };
  if (style === "deepObject") return explode === undefined ? { style } : { style, explode };
  return explode === false ? { explode: false } : {};
}

function planParams(spec: Spec, path: string, parameters: JsonMap[], depth: number): ParamPlan {
  const { root } = spec;
  const plan: ParamPlan = {
    properties: {},
    required: new Set(),
    params: [],
    mapped: false,
    query: [],
    headers: {},
    queryArgs: new Map(),
    examples: [],
  };
  const rank = (parameter: JsonMap) => {
    const at = LOCATIONS.indexOf(text(parameter.in) as HostedParamLocation);
    return at < 0 ? LOCATIONS.length : at;
  };
  const ordered = [...parameters].sort((a, b) => rank(a) - rank(b));
  const placeholders = new Set([...path.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)].map((match) => match[1]!));
  for (const parameter of ordered) {
    const place = text(parameter.in) as HostedParamLocation;
    const wire = text(parameter.name);
    if (!LOCATIONS.includes(place)) continue;
    if (place === "path" && !placeholders.has(cleanParamName(wire))) continue;
    const lower = wire.toLowerCase();
    if (place === "header") {
      if (!HEADER_NAME.test(wire)) continue;
      const fixed = singleValue(root, parameter);
      if (fixed !== null && (parameter.required === true || lower === "accept")) {
        if (lower === "accept" || !SKIPPED_HEADERS.has(lower)) plan.headers[wire] = fixed;
        continue;
      }
      if (SKIPPED_HEADERS.has(lower)) continue;
    }
    if (place !== "path" && (!WIRE_NAME.test(wire) || spec.credentials.has(`${place}:${lower}`))) continue;
    const taken = new Set(Object.keys(plan.properties));
    const arg = place === "path" ? cleanParamName(wire) : argName(wire, place, taken, text(parameter["x-llmhub-arg"]));
    if (!arg || !ARG_NAME.test(arg) || taken.has(arg)) continue;
    const content = jsonContentSchema(parameter);
    const field = compact(root, content ?? parameter.schema ?? parameter, depth, new Set());
    const description = text(parameter.description);
    plan.properties[arg] = description ? { ...field, description: clip(description, MAX_FIELD_TEXT) } : field;
    if (place === "path" || parameter.required === true) plan.required.add(arg);
    const param: HostedParam = { arg, name: WIRE_NAME.test(wire) ? wire : arg, in: place };
    if (place === "query") {
      Object.assign(param, queryStyle(parameter));
      plan.query.push(arg);
      plan.queryArgs.set(wire, arg);
    }
    if (place !== "path" && (arg !== wire || place !== "query" || param.style || param.explode !== undefined)) plan.mapped = true;
    plan.params.push(param);
    const values = exampleValues(root, parameter);
    const examples = values.length ? values : exampleValues(root, deref(root, content ?? parameter.schema, new Set()).node);
    if (examples.length) plan.examples.push({ arg, values: examples });
  }
  for (const match of path.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)) {
    const name = match[1]!;
    if (!(name in plan.properties)) {
      plan.properties[name] = { type: "string" };
      plan.params.push({ arg: name, name, in: "path" });
    }
    plan.required.add(name);
  }
  return plan;
}

function bodyExtension(operation: JsonMap): { into?: string; fixed?: JsonMap } {
  const extension = asMap(operation["x-llmhub-body"]);
  if (!extension) return {};
  const into = text(extension.into);
  const fixed = asMap(extension.fixed);
  return {
    ...(into && WIRE_NAME.test(into) ? { into } : {}),
    ...(fixed && Object.keys(fixed).length && size(fixed) <= MAX_FIXED_CHARS ? { fixed } : {}),
  };
}

function rawProperties(root: JsonMap, schema: unknown): Map<string, JsonMap> {
  const resolved = deref(root, schema, new Set());
  if (!resolved.node) return new Map();
  const node = flatten(root, resolved.node, resolved.trail);
  const out = new Map<string, JsonMap>();
  for (const [name, value] of Object.entries(asMap(node.properties) ?? {})) {
    const field = deref(root, value, resolved.trail).node;
    if (field) out.set(name, field);
  }
  return out;
}

function isFile(root: JsonMap, node: JsonMap | undefined): boolean {
  if (!node) return false;
  const type = text(node.type).toLowerCase();
  const format = text(node.format).toLowerCase();
  if (type === "file" || format === "binary" || format === "base64" || text(node.contentMediaType) || text(node.contentEncoding)) return true;
  if (isArrayType(node.type)) return isFile(root, deref(root, node.items, new Set()).node ?? undefined);
  return false;
}

function fileArg(field: JsonMap, many: boolean): JsonMap {
  const description = text(field.description);
  if (many) return { type: "array", items: HOSTED_FILE_SCHEMA, ...(description ? { description } : {}) };
  return description ? { ...HOSTED_FILE_SCHEMA, description } : HOSTED_FILE_SCHEMA;
}

function rawArg(choice: BodyChoice, schema: JsonMap): JsonMap {
  const own = text(schema.description);
  const xmlName = text(asMap(schema.xml)?.name);
  const detail =
    choice.encoding === "binary"
      ? `Base64-encoded request body (${choice.media}).`
      : choice.encoding === "xml"
        ? `XML document${xmlName ? ` with root element <${xmlName}>` : ""} sent as the request body.`
        : `Text sent as the request body (${choice.media}).`;
  const description = own.includes(detail) ? own : [own, detail].filter(Boolean).join(" ");
  return { type: "string", description: clip(description, MAX_FIELD_TEXT) };
}

function bodyBase(choice: BodyChoice, extension: { into?: string; fixed?: JsonMap }): HostedBody {
  const body: HostedBody = { encoding: choice.encoding };
  const media = choice.media.trim();
  const plain = media.split(";")[0]!.trim().toLowerCase();
  const standard = plain === DEFAULT_MEDIA[choice.encoding] || plain === "*/*" || choice.encoding === "multipart" || choice.encoding === "form";
  if (!standard && MEDIA_TYPE.test(media)) body.contentType = media;
  if (extension.into) body.into = extension.into;
  if (extension.fixed) body.fixed = extension.fixed;
  return body;
}

function needsBody(body: HostedBody): boolean {
  return (
    body.encoding !== "json" ||
    Boolean(body.contentType || body.root || body.into || body.fixed || body.files?.length || (body.fields && Object.keys(body.fields).length))
  );
}

function objectView(compacted: JsonMap): JsonMap {
  if (asMap(compacted.properties) || !Array.isArray(compacted.anyOf)) return compacted;
  return mergedObject(compacted.anyOf.map((variant) => asMap(variant) ?? {})) ?? compacted;
}

function bodyPlan(
  spec: Spec,
  verb: (typeof METHODS)[number],
  path: string,
  operation: JsonMap,
  choice: BodyChoice,
  depth: number,
  taken: Set<string>,
): BodyPlan {
  const { root } = spec;
  const extension = bodyExtension(operation);
  const body = bodyBase(choice, extension);
  const finish = (plan: Omit<BodyPlan, "body">): BodyPlan => (needsBody(body) ? { ...plan, body } : plan);
  const declared = deref(root, choice.schema, new Set()).node ?? {};
  const rootName = text(declared["x-llmhub-arg"]);
  if (choice.encoding === "xml" || choice.encoding === "text" || choice.encoding === "binary") {
    const arg = argName("body", "request", taken, rootName)!;
    body.root = arg;
    const examples = choice.examples
      .map((value) => (typeof value === "string" ? value : choice.encoding === "binary" ? null : JSON.stringify(value)))
      .filter((value): value is string => value !== null)
      .map((value) => ({ [arg]: value }));
    return finish({
      properties: { [arg]: rawArg(choice, declared) },
      required: choice.required ? [arg] : [],
      open: false,
      unlisted: false,
      borrowed: "",
      examples,
    });
  }
  let schema = choice.schema;
  if (extension.into) {
    const inner = rawProperties(root, schema).get(extension.into);
    if (inner) schema = inner;
  }
  const fixedKeys = new Set(Object.keys(extension.fixed ?? {}));
  const pathNames = new Set([...path.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1]!.toLowerCase()));
  const echo = Boolean(refOf(choice.schema)) && refOf(choice.schema) === refOf(successSchema(root, operation));
  const compacted = compact(root, schema, depth + 1, new Set());
  const view = objectView(compacted);
  const raw = rawProperties(root, schema);
  const properties: JsonMap = {};
  const argOf = new Map<string, string>();
  const fields: Record<string, string> = {};
  const files: string[] = [];
  for (const [wire, field] of Object.entries(asMap(view.properties) ?? {})) {
    if (!WIRE_NAME.test(wire) || fixedKeys.has(wire)) continue;
    if (echo && (spec.envelope.has(wire) || pathNames.has(wire.toLowerCase()))) continue;
    const source = raw.get(wire);
    const arg = argName(wire, "body", taken, text(source?.["x-llmhub-arg"]));
    if (!arg) continue;
    taken.add(arg);
    const file = choice.encoding === "multipart" && isFile(root, source);
    properties[arg] = file ? fileArg(asMap(field) ?? {}, isArrayType(source?.type)) : field;
    if (file) files.push(arg);
    if (arg !== wire) fields[arg] = wire;
    argOf.set(wire, arg);
  }
  if (files.length) body.files = files.slice(0, 20);
  if (Object.keys(fields).length) body.fields = fields;
  const examples = bodyExamples(choice.examples, extension, argOf, null);
  const required = choice.required && !echo ? names(view.required).flatMap((wire) => argOf.get(wire) ?? []) : [];
  const declaredType = view.type;
  const scalarRoot =
    declaredType !== undefined && !(declaredType === "object" || (Array.isArray(declaredType) && declaredType.includes("object")));
  if (!Object.keys(properties).length && scalarRoot) {
    const arg = argName(isArrayType(declaredType) ? "items" : "body", "request", taken, rootName)!;
    taken.add(arg);
    body.root = arg;
    return finish({
      properties: { [arg]: compacted },
      required: choice.required ? [arg] : [],
      open: false,
      unlisted: false,
      borrowed: "",
      examples: bodyExamples(choice.examples, extension, argOf, arg),
    });
  }
  const open = view.additionalProperties === true || Boolean(asMap(view.additionalProperties));
  if (Object.keys(properties).length || asMap(view.additionalProperties)) {
    return finish({ properties, required, open, unlisted: false, borrowed: "", examples });
  }
  const entity = isRpc(path, spec.prefix) ? undefined : spec.entities.get(resourceOf(path, spec.prefix));
  if (entity) {
    const borrowed = compact(root, entity.schema, depth + 1, new Set());
    const source = asMap(borrowed.properties) ?? asMap(asMap(borrowed.items)?.properties) ?? {};
    for (const [name, field] of Object.entries(source)) {
      if (!ARG_NAME.test(name) || taken.has(name) || spec.envelope.has(name)) continue;
      if (pathNames.has(name.toLowerCase()) || (verb === "post" && name.toLowerCase() === "id")) continue;
      properties[name] = field;
    }
  }
  return finish({
    properties,
    required: [],
    open: true,
    unlisted: true,
    borrowed: entity && Object.keys(properties).length ? entity.source : "",
    examples,
  });
}

function bodyExamples(
  values: unknown[],
  extension: { into?: string; fixed?: JsonMap },
  argOf: Map<string, string>,
  root: string | null,
): JsonMap[] {
  const out: JsonMap[] = [];
  for (const value of values) {
    if (root) {
      out.push({ [root]: value });
      continue;
    }
    let map = asMap(value);
    if (map && extension.into && asMap(map[extension.into])) map = asMap(map[extension.into]);
    if (!map) continue;
    const example: JsonMap = {};
    for (const [wire, item] of Object.entries(map)) {
      if (extension.fixed && wire in extension.fixed) continue;
      const arg = argOf.get(wire);
      if (arg) example[arg] = item;
    }
    if (Object.keys(example).length) out.push(example);
  }
  return out;
}

function inputOf(
  spec: Spec,
  verb: (typeof METHODS)[number],
  path: string,
  operation: JsonMap,
  parameters: JsonMap[],
  choice: BodyChoice | null,
  depth: number,
): Input {
  const plan = planParams(spec, path, parameters, depth);
  const properties: JsonMap = { ...plan.properties };
  const required = new Set(plan.required);
  const fields = choice ? bodyPlan(spec, verb, path, operation, choice, depth, new Set(Object.keys(properties))) : null;
  Object.assign(properties, fields?.properties ?? {});
  for (const name of fields?.required ?? []) required.add(name);
  const inputSchema: JsonMap = { type: "object", properties };
  if (required.size) inputSchema.required = [...required];
  if (fields?.open) inputSchema.additionalProperties = true;
  return {
    inputSchema,
    query: plan.query.slice(0, 50),
    open: fields?.unlisted === true,
    borrowed: fields?.borrowed ?? "",
    ...(plan.mapped ? { params: plan.params.slice(0, MAX_HOSTED_PARAMS) } : {}),
    ...(Object.keys(plan.headers).length ? { headers: plan.headers } : {}),
    ...(fields?.body ? { body: fields.body } : {}),
    plan,
    bodyPlan: fields,
  };
}

function examplesOf(operation: JsonMap, input: Input): JsonMap[] | undefined {
  const explicit = Array.isArray(operation["x-llmhub-examples"])
    ? operation["x-llmhub-examples"].flatMap((item) => (asMap(item) && size(item) <= MAX_EXAMPLE_CHARS ? [asMap(item)!] : []))
    : [];
  if (explicit.length) return explicit.slice(0, MAX_HOSTED_EXAMPLES);
  const sources = input.plan.examples;
  const bodies = input.bodyPlan?.examples ?? [];
  const count = Math.min(MAX_HOSTED_EXAMPLES, Math.max(bodies.length, ...sources.map((source) => source.values.length), 0));
  const out: JsonMap[] = [];
  const seen = new Set<string>();
  for (let at = 0; at < count; at += 1) {
    const example: JsonMap = {};
    for (const source of sources) {
      const value = source.values[at] ?? source.values[0];
      if (value !== undefined) example[source.arg] = value;
    }
    Object.assign(example, bodies[at] ?? {});
    const key = JSON.stringify(example);
    if (!Object.keys(example).length || seen.has(key) || key.length > MAX_EXAMPLE_CHARS) continue;
    seen.add(key);
    out.push(example);
  }
  return out.length ? out : undefined;
}

function escapePointer(name: string): string {
  return name.replace(/~/g, "~0").replace(/\//g, "~1");
}

function listPointer(view: JsonMap, nested: boolean): string | null {
  const properties = asMap(view.properties);
  if (!properties) return null;
  const arrays = Object.entries(properties).filter(([, field]) => isArrayType(asMap(field)?.type));
  const named = LIST_FIELDS.map((name) => arrays.find(([key]) => key.toLowerCase() === name)).find(Boolean);
  const objects = arrays.filter(([, field]) => isObjectSchema(asMap(asMap(field)?.items) ?? {}));
  const chosen = named ?? (objects.length === 1 ? objects[0] : undefined);
  if (chosen) return `/${escapePointer(chosen[0])}`;
  if (nested) return null;
  for (const wrapper of LIST_WRAPPERS) {
    const entry = Object.entries(properties).find(([key]) => key.toLowerCase() === wrapper);
    const inner = asMap(entry?.[1]);
    const deeper = inner ? listPointer(inner, true) : null;
    if (deeper) return `/${escapePointer(entry![0])}${deeper}`;
  }
  return null;
}

function fieldPointers(view: JsonMap, prefix = "", depth = 0): { pointer: string; name: string; field: JsonMap }[] {
  const properties = asMap(view.properties);
  if (!properties || depth > 3) return [];
  const out: { pointer: string; name: string; field: JsonMap }[] = [];
  for (const [name, value] of Object.entries(properties)) {
    const field = asMap(value) ?? {};
    const at = `${prefix}/${escapePointer(name)}`;
    out.push({ pointer: at, name, field });
    if (isObjectSchema(field)) out.push(...fieldPointers(field, at, depth + 1));
  }
  return out;
}

function numeric(field: unknown): boolean {
  const type = asMap(field)?.type;
  return type === "integer" || type === "number" || (Array.isArray(type) && (type.includes("integer") || type.includes("number")));
}

function paginationOf(view: JsonMap | null, plan: ParamPlan, linkHeader: boolean): HostedPagination | undefined {
  const queryArgs = [...plan.queryArgs.entries()];
  const param = (pattern: RegExp, number: boolean) =>
    queryArgs.find(([wire, arg]) => pattern.test(wire) && (!number || numeric(plan.properties[arg])))?.[1];
  const cursorParam = param(CURSOR_PARAM, false);
  const fields = view ? fieldPointers(view) : [];
  const cursorField = fields.find(({ name, field }) => CURSOR_FIELD.test(name) && !isObjectSchema(field) && !isArrayType(field.type));
  const linkField =
    fields.find(({ name, field }) => NEXT_LINK_FIELD.test(name) && !isObjectSchema(field)) ??
    fields
      .filter(({ name, field }) => NEXT_LINK_FIELD.test(name) && isObjectSchema(field))
      .map(({ pointer: at, field }) => (asMap(asMap(field.properties)?.href) ? { pointer: `${at}/href` } : null))
      .find(Boolean);
  if (cursorParam && cursorField) return { kind: "cursor", param: cursorParam, next: cursorField.pointer };
  if (linkHeader) return { kind: "link" };
  if (linkField && JSON_POINTER.test(linkField.pointer)) return { kind: "link", next: linkField.pointer };
  if (cursorParam) return { kind: "cursor", param: cursorParam };
  const page = param(PAGE_PARAM, true);
  if (page) return { kind: "page", param: page };
  const offset = param(OFFSET_PARAM, true);
  return offset ? { kind: "offset", param: offset } : undefined;
}

function paginationExtension(value: unknown, plan: ParamPlan, properties: JsonMap): HostedPagination | undefined {
  const map = asMap(value);
  const kind = text(map?.kind) as HostedPagination["kind"];
  if (!map || !(HOSTED_PAGINATION_KINDS as readonly string[]).includes(kind)) return undefined;
  const out: HostedPagination = { kind };
  const param = text(map.param);
  const arg = plan.queryArgs.get(param) ?? (param in properties ? param : "");
  if (arg && ARG_NAME.test(arg)) out.param = arg;
  const next = text(map.next);
  if (next && JSON_POINTER.test(next)) out.next = next;
  return out;
}

function responseOf(spec: Spec, operation: JsonMap, input: Input, action: McpToolAction, path: string): HostedResponse | undefined {
  const { root } = spec;
  const success = successResponse(root, operation);
  const response: HostedResponse = {};
  let schema: unknown;
  let json = true;
  if (success) {
    const documented = Object.keys(asMap(success.headers) ?? {}).filter(
      (name) => RESPONSE_HEADERS.has(name.toLowerCase()) && HEADER_NAME.test(name),
    );
    if (documented.length) response.headers = documented.slice(0, MAX_RESPONSE_HEADERS);
    const content = asMap(success.content);
    let media = "";
    if (content) {
      media = pickMedia(Object.keys(content)) ?? "";
      schema = media ? asMap(content[media])?.schema : undefined;
    } else if (success.schema !== undefined) {
      schema = success.schema;
      const fileType = text(deref(root, schema, new Set()).node?.type).toLowerCase() === "file";
      media = pickMedia(consumesOf(root, operation, "produces")) ?? (fileType ? "application/octet-stream" : "application/json");
      if (fileType && encodingOf(media) === "json") media = "application/octet-stream";
    }
    if (media) {
      const encoding = encodingOf(media);
      const plain = media.split(";")[0]!.trim().toLowerCase();
      if (encoding === "json") {
        if (plain !== "application/json" && plain !== "*/*" && media.length <= 200) response.accept = media;
      } else {
        json = false;
        response.kind = encoding === "binary" ? "binary" : "text";
        const standard = plain === (encoding === "binary" ? "application/octet-stream" : "text/plain");
        if (!standard && media.length <= 200) response.accept = media;
      }
    }
  }
  if (json && schema !== undefined) {
    for (const depth of OUTPUT_DEPTHS) {
      const out = compact(root, schema, depth, new Set(), "output");
      const kind = Array.isArray(out.type) ? out.type.filter((type) => type !== "null") : [out.type];
      if (kind.length !== 1 || (kind[0] !== "object" && kind[0] !== "array")) break;
      if (size(out) <= MAX_OUTPUT_CHARS) {
        response.outputSchema = out;
        break;
      }
    }
  }
  const view = json && schema !== undefined ? compact(root, schema, VIEW_DEPTH, new Set(), "output") : null;
  const declaredItems = text(operation["x-llmhub-items"]);
  const collection = !/\}\/?$/.test(path);
  if (operation["x-llmhub-items"] !== undefined && JSON_POINTER.test(declaredItems)) response.items = declaredItems;
  else if (view && action === "read" && collection) {
    const items = listPointer(view, false);
    if (items && JSON_POINTER.test(items)) response.items = items;
  }
  const declared = paginationExtension(operation["x-llmhub-pagination"], input.plan, asMap(input.inputSchema.properties) ?? {});
  const linkHeader = (response.headers ?? []).some((name) => name.toLowerCase() === "link");
  const detected = declared ?? (action === "read" ? paginationOf(view, input.plan, linkHeader) : undefined);
  if (detected) response.pagination = detected;
  return Object.keys(response).length ? response : undefined;
}

function openNote(borrowed: string): string {
  return borrowed
    ? ` The API documentation does not list the request fields; the fields shown are those of the records returned by GET ${borrowed}, and other fields the API accepts may be passed too.`
    : " The API documentation does not list the request fields; pass the fields the API expects.";
}

function actionOf(method: HostedTool["method"], operationId: string, summary: string): McpToolAction {
  if (classifySideEffect(method, operationId, summary) === "destructive") return "delete";
  if (method === "POST" && READ_WORDS.has(snake(operationId).split("_")[0] ?? "")) return "read";
  return method === "GET" ? "read" : "write";
}

function declaredAction(operation: JsonMap): McpToolAction | null {
  const value = text(operation["x-llmhub-action"]);
  return (MCP_ACTIONS as readonly string[]).includes(value) ? (value as McpToolAction) : null;
}

function headerMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, raw] of Object.entries(asMap(value) ?? {})) {
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const header = String(raw);
    const lower = name.toLowerCase();
    if (!HEADER_NAME.test(name) || !controlFree(header) || header.length > MAX_STATIC_HEADER) continue;
    if (lower !== "accept" && SKIPPED_HEADERS.has(lower)) continue;
    out[name] = header;
  }
  return Object.fromEntries(Object.entries(out).slice(0, 20));
}

function toolOf(spec: Spec, entry: Operation): Draft | null {
  const { root } = spec;
  const { verb, pathItem, operation, hint } = entry;
  const method = verb.toUpperCase() as HostedTool["method"];
  const path = entry.path.replace(/\{([^{}]*)\}/g, (_match, inner: string) => `{${cleanParamName(inner)}}`);
  const operationId = text(operation.operationId);
  const summary = text(operation.summary);
  const detail = text(operation.description);
  const tag = names(operation.tags)[0]?.trim() ?? "";
  const parameters = parametersOf(root, pathItem, operation);
  const choice = method === "GET" || method === "DELETE" ? null : bodyOf(root, operation, parameters);
  const name = cleanToolName(operationId || (hint ? cleanToolName(hint) : "") || operationName(verb, path, spec.prefix) || `${verb}_${path}`);
  const title = summary ? firstSentence(summary) : tag ? `${tag}: ${method} ${path}` : `${method} ${path}`;
  const action = declaredAction(operation) ?? actionOf(method, operationId || name, summary);
  for (const depth of SCHEMA_DEPTHS) {
    const input = inputOf(spec, verb, path, operation, parameters, choice, depth);
    if (JSON.stringify(input.inputSchema).length > MAX_SCHEMA_CHARS) continue;
    const described = detail || summary || title;
    const note = input.open ? openNote(input.borrowed) : "";
    const description = note && !described.includes(note.trim()) ? `${clip(described, 1500)}${note}` : described;
    const headers = { ...(input.headers ?? {}), ...headerMap(operation["x-llmhub-headers"]) };
    const response = responseOf(spec, operation, input, action, path);
    const examples = examplesOf(operation, input);
    const base = {
      name,
      title: clip(title, 200),
      description: clip(description, 2000),
      action,
      method,
      path,
      query: input.query,
      inputSchema: input.inputSchema,
    };
    const mapping = {
      ...(input.params ? { params: input.params } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(input.body ? { body: input.body } : {}),
    };
    const extras = { ...(response ? { response } : {}), ...(examples ? { examples } : {}) };
    for (const candidate of [{ ...base, ...mapping, ...extras }, { ...base, ...mapping }, base]) {
      const parsed = hostedToolSchema.safeParse(candidate);
      if (parsed.success) return { tool: parsed.data, tag };
    }
    return null;
  }
  return null;
}

function distinctNames(drafts: Draft[]): HostedTool[] {
  const counts = new Map<string, number>();
  for (const { tool } of drafts) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  return drafts.map(({ tool, tag }) => {
    const slug = asciiSlug(tag);
    if ((counts.get(tool.name) ?? 0) < 2 || !slug || tool.name.endsWith(`_${slug}`)) return tool;
    return { ...tool, name: cleanToolName(`${tool.name.slice(0, 63 - slug.length)}_${slug}`) };
  });
}

function baseUrlOf(root: JsonMap): string {
  const server = asMap(Array.isArray(root.servers) ? root.servers[0] : null);
  if (server) {
    const variables = asMap(server.variables) ?? {};
    return text(server.url)
      .replace(/\{([^{}]+)\}/g, (match, name: string) => text(asMap(variables[name])?.default) || match)
      .replace(/\/+$/, "");
  }
  const host = text(root.host);
  if (!host) return "";
  const schemes = names(root.schemes);
  const scheme = schemes.includes("https") ? "https" : schemes[0] || "https";
  return `${scheme}://${host}${text(root.basePath)}`.replace(/\/+$/, "");
}

function authOf(root: JsonMap): Auth {
  const schemes = asMap(asMap(root.components)?.securitySchemes) ?? asMap(root.securityDefinitions) ?? {};
  const resolved = new Map<string, JsonMap>();
  const credentials = new Set<string>();
  for (const [key, value] of Object.entries(schemes)) {
    const scheme = deref(root, value, new Set()).node;
    if (!scheme) continue;
    resolved.set(key, scheme);
    if (text(scheme.type).toLowerCase() === "apikey") credentials.add(`${text(scheme.in).toLowerCase()}:${text(scheme.name).toLowerCase()}`);
  }
  const requirements = Array.isArray(root.security) ? root.security.map((entry) => Object.keys(asMap(entry) ?? {})) : [];
  const notes: string[] = [];
  for (const key of [...new Set([...requirements.flat(), ...resolved.keys()])]) {
    const scheme = resolved.get(key);
    if (!scheme) continue;
    const auth = supportedAuth(scheme);
    if (!auth) continue;
    const others = (requirements.find((list) => list.includes(key)) ?? [])
      .filter((other) => other !== key)
      .map((other) => resolved.get(other))
      .filter((other): other is JsonMap => Boolean(other) && text(other!.type).toLowerCase() === "apikey");
    const joined = auth.authType === "header" ? [auth.authHeader, ...others.map((other) => text(other.name))].join(", ") : "";
    if (
      others.length &&
      others.every((other) => text(other.in).toLowerCase() === "header") &&
      joined.length <= 64 &&
      authNameValid("header", joined)
    ) {
      return { auth: { authType: "header", authHeader: joined }, notes, credentials };
    }
    const together = others.map((other) => `${text(other.name)} (${text(other.in) || "header"})`);
    if (together.length) {
      notes.push(
        `The API also requires ${together.join(", ")}; a hosted server sends one credential, so ${together.length > 1 ? "these are" : "this is"} not sent.`,
      );
    }
    return { auth, notes, credentials };
  }
  const cookie = [...resolved.values()].find((scheme) => text(scheme.type).toLowerCase() === "apikey" && text(scheme.in) === "cookie");
  if (cookie) notes.push(`The API authenticates with the ${text(cookie.name)} cookie, which a hosted server does not send.`);
  return { auth: { authType: "none", authHeader: "" }, notes, credentials };
}

function supportedAuth(scheme: JsonMap): Pick<McpDraftServer, "authType" | "authHeader"> | null {
  const type = text(scheme.type).toLowerCase();
  const http = text(scheme.scheme).toLowerCase();
  const header = text(scheme.name);
  if (type === "oauth2" || type === "openidconnect" || (type === "http" && http === "bearer")) return { authType: "bearer", authHeader: "" };
  if (type === "apikey" && text(scheme.in) === "header" && authNameValid("header", header)) return { authType: "header", authHeader: header };
  if (type === "apikey" && text(scheme.in) === "query" && authNameValid("query", header)) return { authType: "query", authHeader: header };
  if (type === "basic" || (type === "http" && http === "basic")) return { authType: "basic", authHeader: "" };
  return null;
}

function specExtras(root: JsonMap): Partial<Pick<HostedSpec, "headers" | "session">> | undefined {
  const headers = hostedSpecFieldsSchema.shape.headers.safeParse(headerMap(root["x-llmhub-headers"]));
  const session = hostedSpecFieldsSchema.shape.session.safeParse(root["x-llmhub-session"]);
  const extras = {
    ...(headers.success && headers.data && Object.keys(headers.data).length ? { headers: headers.data } : {}),
    ...(session.success && session.data ? { session: session.data } : {}),
  };
  return Object.keys(extras).length ? extras : undefined;
}

function isInternal(baseUrl: string): boolean {
  const match = /^(https?):\/\/([^/:]+|\[[^\]]+\])/i.exec(baseUrl);
  if (!match) return false;
  return match[1]!.toLowerCase() === "http" || PRIVATE_HOST.test(match[2]!);
}

function resolvedBase(baseUrl: string, documentUrl: string): string {
  const relative = !baseUrl || baseUrl.startsWith("/") || baseUrl.startsWith(".");
  if (!documentUrl || !relative || !URL.canParse(baseUrl || "/", documentUrl)) return baseUrl;
  const url = new URL(baseUrl || "/", documentUrl);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function absolute(baseUrl: string): boolean {
  return /^https?:\/\/[^/]/i.test(baseUrl);
}

function chosenBase(declared: string, documentUrl: string, address: McpApiAddress): string {
  const given = normalizeBaseUrl(address.given ?? "");
  if (absolute(given)) return given;
  if (absolute(declared)) return declared;
  const hinted = normalizeBaseUrl(address.hinted ?? "");
  if (absolute(hinted)) return declared ? resolvedBase(declared, `${hinted}/`) : hinted;
  return resolvedBase(declared, documentUrl);
}

export function importOpenApi(document: JsonMap, documentUrl = "", address: McpApiAddress = {}, documents?: ApiDocuments): McpOpenApiImport {
  const root = bundle(document, documentUrl, documents);
  const info = asMap(root.info) ?? {};
  const baseUrl = chosenBase(baseUrlOf(root), documentUrl, address);
  const operations: Operation[] = [];
  for (const [key, value] of Object.entries(asMap(root.paths) ?? {})) {
    const pathItem = deref(root, value, new Set()).node;
    if (!pathItem) continue;
    const [path, ...fragment] = key.trim().split("#");
    for (const verb of METHODS) {
      const operation = asMap(pathItem[verb]);
      if (operation) operations.push({ verb, path: path!.trim(), hint: fragment.join("#"), pathItem, operation });
    }
  }
  const handled = operations.slice(0, MAX_OPERATIONS);
  const prefix = commonPrefix(handled.map((entry) => entry.path));
  const { auth, notes, credentials } = authOf(root);
  const spec: Spec = { root, prefix, envelope: envelopeOf(root, handled), entities: entitiesOf(root, prefix, handled), credentials };
  const drafts = handled.flatMap((entry) => toolOf(spec, entry) ?? []);
  const server: McpDraftServer = {
    name: clip(text(info.title) || "API", 48),
    description: clip(text(info.description).split(/\n\s*\n/)[0] ?? "", 500),
    baseUrl: clip(baseUrl, 2048),
    internal: isInternal(baseUrl),
    ...auth,
    notes: clip(notes.join(" "), 2000),
  };
  const tools = rebaseTools(baseUrl, distinctNames(drafts));
  const extras = specExtras(root);
  return {
    server,
    tools: mergeTools([], tools, MAX_OPERATIONS),
    operations: operations.length,
    ...(extras ? { spec: extras } : {}),
  };
}
