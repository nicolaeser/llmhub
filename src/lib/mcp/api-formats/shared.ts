import { parse as parseYaml } from "yaml";
import type { JsonMap } from "@/types/gateway";

export const MAX_SOURCE_CHARS = 30_000_000;
export const MAX_OPERATIONS = 1_000;
export const MAX_SCHEMA_DEPTH = 6;
export const MAX_PROPERTIES = 100;
export const MAX_SAMPLES = 20;
export const MAX_TEXT = 2_000;
export const MAX_EXAMPLE_STRING = 200;
export const MAX_EXAMPLE_ITEMS = 3;

export type ConvertOptions = { url?: string; skip?: readonly string[] };

export type OperationDraft = { method: string; path: string; operation: JsonMap };

const JWT = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./;
const SCHEME_VALUE = /^(?:bearer|basic|token|digest|hawk|aws4-hmac-sha256)\s+\S/i;
const KNOWN_TOKEN = /^(?:sk|pk|rk|xox[abpr]|gh[pousr]|glpat|AKIA|ASIA|AIza|ya29\.|SG\.|key-|shpat_|npm_)[A-Za-z0-9_.-]{6,}/;
const LONG_HEX = /^[0-9a-f]{32,}$/i;
const TOKEN_CHARS = /^[A-Za-z0-9+/_=.~-]{24,}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const SECRET_NAME =
  /(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|apikey|access[_-]?key|authorization|^auth$|auth[_-]|session|cookie|csrf|xsrf|signature|credential|private[_-]?key|bearer|jwt|otp)/i;
const ID_NAME = /(?:^|_)(?:ids?|uuid|guid)$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URI = /^https?:\/\/\S+$/i;
const TEMPLATE_VALUE = /\{\{[^}]*\}\}|<<[^>]*>>|\$\{[^}]*\}/;

export function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

export function clip(value: string, limit = MAX_TEXT): string {
  return value.length > limit ? value.slice(0, limit).trimEnd() : value;
}

export function parseJsonSafe(source: string): unknown {
  if (source.length > MAX_SOURCE_CHARS) return undefined;
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

export function parseYamlSafe(source: string): unknown {
  if (source.length > MAX_SOURCE_CHARS) return undefined;
  try {
    return parseYaml(source, { maxAliasCount: 100 });
  } catch {
    return undefined;
  }
}

export function snakeName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

export function argName(raw: string, fallback = "value"): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const named = /^[A-Za-z]/.test(cleaned) ? cleaned : cleaned ? `p_${cleaned}` : fallback;
  return named.slice(0, 64).replace(/_+$/, "");
}

export function uniqueName(base: string, taken: Set<string>): string {
  const root = (snakeName(base) || "operation").slice(0, 60);
  const start = /^[a-z]/.test(root) ? root : `op_${root}`.slice(0, 60);
  let name = start;
  for (let suffix = 2; taken.has(name); suffix += 1) name = `${start}_${suffix}`;
  taken.add(name);
  return name;
}

export function secretName(name: string): boolean {
  return SECRET_NAME.test(name) && !ID_NAME.test(name);
}

export function secretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (JWT.test(trimmed) || SCHEME_VALUE.test(trimmed) || KNOWN_TOKEN.test(trimmed) || LONG_HEX.test(trimmed)) return true;
  if (UUID.test(trimmed) || DATE_TIME.test(trimmed)) return false;
  return TOKEN_CHARS.test(trimmed) && /[0-9]/.test(trimmed) && /[A-Za-z]/.test(trimmed) && !/^[a-z]+(?:[-_.][a-z]+)*$/.test(trimmed);
}

export function personalValue(value: string): boolean {
  return EMAIL.test(value.trim());
}

export function templated(value: string): boolean {
  return TEMPLATE_VALUE.test(value);
}

export function safeExampleText(name: string, value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || templated(trimmed) || secretName(name) || secretValue(trimmed) || personalValue(trimmed)) return undefined;
  return clip(trimmed, MAX_EXAMPLE_STRING);
}

export function sanitizeExample(value: unknown, key = "", depth = 0): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  if (typeof value === "string") return safeExampleText(key, value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return key && secretName(key) ? undefined : value;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_EXAMPLE_ITEMS)
      .map((item) => sanitizeExample(item, key, depth + 1))
      .filter((item) => item !== undefined);
    return items;
  }
  const map = asMap(value);
  if (!map) return undefined;
  const out: JsonMap = {};
  for (const [name, entry] of Object.entries(map).slice(0, MAX_PROPERTIES)) {
    if (secretName(name)) continue;
    const kept = sanitizeExample(entry, name, depth + 1);
    if (kept !== undefined) out[name] = kept;
  }
  return out;
}

function stringFormat(value: string): string {
  if (UUID.test(value)) return "uuid";
  if (DATE_TIME.test(value)) return "date-time";
  if (DATE.test(value)) return "date";
  if (EMAIL.test(value)) return "email";
  if (URI.test(value)) return "uri";
  return "";
}

export function inferSchema(value: unknown, depth = 0): JsonMap {
  if (depth > MAX_SCHEMA_DEPTH) return {};
  if (value === null || value === undefined) return {};
  if (typeof value === "boolean") return { type: "boolean" };
  if (typeof value === "number") return { type: Number.isInteger(value) ? "integer" : "number" };
  if (typeof value === "string") {
    const format = stringFormat(value);
    return format ? { type: "string", format } : { type: "string" };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_SAMPLES).reduce<JsonMap>((merged, item) => mergeSchemas(merged, inferSchema(item, depth + 1)), {});
    return { type: "array", items };
  }
  const map = asMap(value);
  if (!map) return {};
  const properties: JsonMap = {};
  for (const [name, entry] of Object.entries(map).slice(0, MAX_PROPERTIES)) properties[name] = inferSchema(entry, depth + 1);
  return { type: "object", properties };
}

export function mergeSchemas(left: JsonMap, right: JsonMap): JsonMap {
  if (!Object.keys(left).length) return right;
  if (!Object.keys(right).length) return left;
  if (left.type !== right.type) {
    if ((left.type === "integer" && right.type === "number") || (left.type === "number" && right.type === "integer")) return { type: "number" };
    return left;
  }
  if (left.type === "object") {
    const properties: JsonMap = { ...(asMap(left.properties) ?? {}) };
    for (const [name, entry] of Object.entries(asMap(right.properties) ?? {})) {
      if (Object.keys(properties).length >= MAX_PROPERTIES && !(name in properties)) break;
      properties[name] = name in properties ? mergeSchemas(asMap(properties[name]) ?? {}, asMap(entry) ?? {}) : entry;
    }
    return { type: "object", properties };
  }
  if (left.type === "array") return { type: "array", items: mergeSchemas(asMap(left.items) ?? {}, asMap(right.items) ?? {}) };
  if (left.type === "string" && left.format !== right.format) return { type: "string" };
  return left;
}

export function samplesSchema(samples: unknown[]): JsonMap {
  return samples.slice(0, MAX_SAMPLES).reduce<JsonMap>((merged, sample) => mergeSchemas(merged, inferSchema(sample)), {});
}

export function firstExample(samples: unknown[]): unknown {
  for (const sample of samples) {
    const kept = sanitizeExample(sample);
    if (kept !== undefined && !(asMap(kept) && !Object.keys(kept as JsonMap).length)) return kept;
  }
  return undefined;
}

export function mediaContent(contentType: string, schema: JsonMap, example?: unknown): JsonMap {
  const media: JsonMap = { schema };
  if (example !== undefined) media.example = example;
  return { [contentType]: media };
}

export function originOf(url: string): string {
  if (!URL.canParse(url)) return "";
  const parsed = new URL(url);
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : "";
}

export function documentOf(input: {
  title: string;
  description?: string;
  servers?: string[];
  operations: OperationDraft[];
  securitySchemes?: JsonMap;
  security?: JsonMap[];
  tags?: JsonMap[];
  schemas?: JsonMap;
  extensions?: JsonMap;
}): JsonMap | null {
  const paths: JsonMap = {};
  let count = 0;
  for (const { method, path, operation } of input.operations) {
    if (count >= MAX_OPERATIONS) break;
    const verb = method.toLowerCase();
    const item = (asMap(paths[path]) ?? {}) as JsonMap;
    if (item[verb]) continue;
    item[verb] = operation;
    paths[path] = item;
    count += 1;
  }
  if (!count) return null;
  const info: JsonMap = { title: clip(input.title || "API", 200), version: "1" };
  if (input.description) info.description = clip(input.description, 4_000);
  const document: JsonMap = { openapi: "3.1.0", info };
  const servers = (input.servers ?? []).filter(Boolean);
  if (servers.length) document.servers = servers.map((url) => ({ url }));
  if (input.tags?.length) document.tags = input.tags;
  document.paths = paths;
  const components: JsonMap = {};
  if (input.securitySchemes && Object.keys(input.securitySchemes).length) components.securitySchemes = input.securitySchemes;
  if (input.schemas && Object.keys(input.schemas).length) components.schemas = input.schemas;
  if (Object.keys(components).length) document.components = components;
  if (input.security?.length) document.security = input.security;
  return { ...document, ...(input.extensions ?? {}) };
}
