import {
  argName,
  asMap,
  clip,
  documentOf,
  firstExample,
  mediaContent,
  safeExampleText,
  samplesSchema,
  secretName,
  templated,
  uniqueName,
  type OperationDraft,
} from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

export type SampleParam = { name: string; value: string; description: string; required: boolean };

export type SampleField = SampleParam & { file: boolean };

export type SampleBody =
  | { kind: "json"; contentType: string; samples: unknown[] }
  | { kind: "form" | "multipart"; fields: SampleField[] }
  | { kind: "xml" | "text" | "binary"; contentType: string }
  | { kind: "graphql"; query: string; variables: unknown[] };

export type SampleAuth = { type: "bearer" | "basic" | "oauth2" } | { type: "apikey"; name: string; in: "header" | "query" };

export type SampleResponse = { status: number; description: string; contentType: string; samples: unknown[] };

export type SampleRequest = {
  name: string;
  description: string;
  tags: string[];
  method: string;
  server: string;
  path: string;
  pathParams: SampleParam[];
  query: SampleParam[];
  headers: SampleParam[];
  body: SampleBody | null;
  auth?: SampleAuth | null;
  responses: SampleResponse[];
};

export type SampleCollection = {
  title: string;
  description: string;
  requests: SampleRequest[];
  auth: SampleAuth | null;
  tags?: JsonMap[];
  examples?: boolean;
};

export type SplitUrl = { server: string; path: string; pathParams: string[]; query: SampleParam[] };

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const SKIPPED_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "authorization",
  "cache-control",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "origin",
  "pragma",
  "referer",
  "user-agent",
  "proxy-authorization",
  "x-requested-with",
  "te",
  "upgrade-insecure-requests",
]);
const API_KEY_HEADER =
  /^(?:x-)?(?:api[-_]?key|apikey|auth[-_]?token|access[-_]?token|x-auth|token|subscription-key|ocp-apim-subscription-key)$/i;
const API_KEY_QUERY = /^(?:api[-_]?key|apikey|key|access[-_]?token|auth[-_]?token|token)$/i;
const CONSTANT_VARIABLE = /(?:base|host|url|server|domain|api|version|env|prefix|root)/i;
const VERSION_VALUE = /^v?\d+(?:\.\d+)*$/;

export function templateName(raw: string): string {
  return raw.trim().replace(/^_\./, "").replace(/^\$/, "").trim();
}

function variableValue(variables: ReadonlyMap<string, string>, name: string): string {
  return variables.get(name) ?? variables.get(name.toLowerCase()) ?? "";
}

function substituted(value: string, variables: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 4) return value;
  const next = value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, inner: string) => {
    const name = templateName(inner);
    const found = variableValue(variables, name);
    return found ? found : match;
  });
  return next === value ? value : substituted(next, variables, depth + 1);
}

export function splitTemplateUrl(raw: string, variables: ReadonlyMap<string, string>): SplitUrl | null {
  const hashless = raw.trim().split("#")[0]!;
  const queryAt = hashless.indexOf("?");
  const address = queryAt >= 0 ? hashless.slice(0, queryAt) : hashless;
  const query: SampleParam[] = [];
  if (queryAt >= 0) {
    for (const pair of hashless.slice(queryAt + 1).split("&")) {
      if (!pair) continue;
      const at = pair.indexOf("=");
      const name = decodeSafe(at >= 0 ? pair.slice(0, at) : pair);
      if (name) query.push({ name, value: decodeSafe(at >= 0 ? pair.slice(at + 1) : ""), description: "", required: false });
    }
  }
  let server = "";
  let rest: string;
  const leading = /^\{\{\s*([^{}]+?)\s*\}\}(.*)$/.exec(address);
  if (leading) {
    const value = substituted(`{{${leading[1]}}}`, variables);
    server = /^https?:\/\//i.test(value) ? value : "";
    rest = leading[2] ?? "";
  } else {
    const resolvedAddress = substituted(address, variables);
    const absolute = /^(https?:\/\/)?([^/?#\s]+)(\/.*)?$/i.exec(resolvedAddress);
    if (absolute && (absolute[1] || /\.|:\d+$|^localhost$/i.test(absolute[2]!))) {
      const host = absolute[2]!;
      server = templated(host) ? "" : `${absolute[1] ?? "https://"}${host}`;
      rest = absolute[3] ?? "/";
    } else rest = resolvedAddress;
  }
  if (server && !URL.canParse(server)) server = "";
  if (server) server = server.replace(/\/+$/, "");
  const pathParams: string[] = [];
  const segments = rest.split("/").filter((segment) => segment !== "");
  const path = segments
    .map((segment) => {
      const colon = /^:([A-Za-z_][\w-]*)$/.exec(segment);
      if (colon) {
        const name = argName(colon[1]!, "id");
        pathParams.push(name);
        return `{${name}}`;
      }
      return segment
        .replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, inner: string) => {
          const name = templateName(inner);
          const known = variableValue(variables, name);
          if (known && (CONSTANT_VARIABLE.test(name) || VERSION_VALUE.test(known)) && !/^\d+$/.test(known))
            return known.replace(/^\/+|\/+$/g, "");
          const param = argName(name, "id");
          pathParams.push(param);
          return `{${param}}`;
        })
        .replace(/\{([^{}]+)\}/g, (match, inner: string) => {
          const param = argName(inner, "id");
          if (!pathParams.includes(param)) pathParams.push(param);
          return `{${param}}`;
        });
    })
    .join("/");
  const cleanPath = `/${path}`.replace(/\/{2,}/g, "/");
  if (/[\s<>"]/.test(cleanPath)) return null;
  return { server, path: cleanPath.length > 1 ? cleanPath.replace(/\/+$/, "") : cleanPath, pathParams: [...new Set(pathParams)], query };
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

export function requiredHint(description: string): boolean {
  return /\brequired\b|\bmandatory\b|\bpflicht/i.test(description) && !/\boptional\b/i.test(description);
}

function paramSchema(value: string): JsonMap {
  if (/^-?\d+$/.test(value) && value.length < 16) return { type: "integer" };
  if (/^-?\d+\.\d+$/.test(value)) return { type: "number" };
  if (value === "true" || value === "false") return { type: "boolean" };
  return { type: "string" };
}

function typedExample(value: string, schema: JsonMap): unknown {
  if (schema.type === "integer" || schema.type === "number") return Number(value);
  if (schema.type === "boolean") return value === "true";
  return value;
}

function parameterOf(param: SampleParam, location: "path" | "query" | "header", examples: boolean): JsonMap {
  const sample = safeExampleText(param.name, param.value);
  const schema = sample === undefined ? { type: "string" } : paramSchema(sample);
  const parameter: JsonMap = { name: param.name, in: location, required: location === "path" ? true : param.required, schema };
  if (param.description) parameter.description = clip(param.description, 500);
  if (examples && sample !== undefined) parameter.example = typedExample(sample, schema);
  return parameter;
}

function schemeKey(auth: SampleAuth): string {
  if (auth.type === "apikey") return `apiKey_${argName(auth.name, "key")}_${auth.in}`;
  return `${auth.type}Auth`;
}

function schemeOf(auth: SampleAuth): JsonMap {
  if (auth.type === "bearer") return { type: "http", scheme: "bearer" };
  if (auth.type === "basic") return { type: "http", scheme: "basic" };
  if (auth.type !== "apikey") return { type: "oauth2", flows: {} };
  return { type: "apiKey", in: auth.in, name: auth.name };
}

function fieldsBody(fields: SampleField[], multipart: boolean, examples: boolean): JsonMap {
  const properties: JsonMap = {};
  const required: string[] = [];
  const example: JsonMap = {};
  for (const field of fields) {
    if (!field.name || field.name in properties) continue;
    const schema: JsonMap = field.file ? { type: "string", format: "binary" } : { type: "string" };
    if (field.description) schema.description = clip(field.description, 500);
    properties[field.name] = schema;
    if (field.required) required.push(field.name);
    const value = field.file || !examples ? undefined : safeExampleText(field.name, field.value);
    if (value !== undefined) example[field.name] = value;
  }
  const schema: JsonMap = { type: "object", properties };
  if (required.length) schema.required = required;
  const contentType = multipart ? "multipart/form-data" : "application/x-www-form-urlencoded";
  return mediaContent(contentType, schema, Object.keys(example).length ? example : undefined);
}

function bodyParts(body: SampleBody, examples: boolean): { requestBody: JsonMap; extension?: JsonMap } {
  if (body.kind === "json") {
    const example = examples ? firstExample(body.samples) : undefined;
    return {
      requestBody: {
        required: body.samples.length > 0,
        content: mediaContent(body.contentType || "application/json", samplesSchema(body.samples), example),
      },
    };
  }
  if (body.kind === "form" || body.kind === "multipart") {
    return { requestBody: { required: body.fields.length > 0, content: fieldsBody(body.fields, body.kind === "multipart", examples) } };
  }
  if (body.kind === "graphql") {
    const variables = samplesSchema(body.variables);
    const schema: JsonMap = Object.keys(variables).length ? variables : { type: "object", properties: {} };
    return {
      requestBody: { content: mediaContent("application/json", schema, examples ? firstExample(body.variables) : undefined) },
      extension: { fixed: { query: body.query }, into: "variables" },
    };
  }
  if (body.kind !== "xml" && body.kind !== "text" && body.kind !== "binary") return { requestBody: {} };
  const format = body.kind === "binary" ? { type: "string", format: "binary" } : { type: "string" };
  return { requestBody: { content: mediaContent(body.contentType, format) } };
}

function responsesOf(responses: SampleResponse[], examples: boolean): JsonMap {
  const out: JsonMap = {};
  for (const response of responses) {
    const code = response.status >= 100 && response.status < 600 ? String(response.status) : "default";
    if (out[code]) continue;
    const entry: JsonMap = { description: clip(response.description || "Response", 200) };
    if (response.samples.length) {
      const example = examples ? firstExample(response.samples) : undefined;
      entry.content = mediaContent(response.contentType || "application/json", samplesSchema(response.samples), example);
    } else if (response.contentType) entry.content = mediaContent(response.contentType, {});
    out[code] = entry;
  }
  return Object.keys(out).length ? out : { "200": { description: "Successful response" } };
}

function sameAuth(left: SampleAuth | null | undefined, right: SampleAuth | null): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right);
}

type HeaderStats = { values: Set<string>; count: number; secret: boolean };

function staticHeaders(requests: SampleRequest[]): Map<string, string> {
  const stats = new Map<string, HeaderStats>();
  for (const request of requests) {
    for (const header of request.headers) {
      const key = header.name.toLowerCase();
      const entry = stats.get(key) ?? { values: new Set<string>(), count: 0, secret: false };
      entry.count += 1;
      entry.values.add(header.value.trim());
      if (secretName(header.name) || safeExampleText(header.name, header.value) === undefined) entry.secret = true;
      stats.set(key, entry);
    }
  }
  const out = new Map<string, string>();
  for (const [key, entry] of stats) {
    if (entry.secret || entry.values.size !== 1 || entry.count < Math.max(2, Math.ceil(requests.length / 2))) continue;
    out.set(key, [...entry.values][0]!);
  }
  return out;
}

export function headerAuth(headers: SampleParam[]): SampleAuth | null {
  for (const header of headers) {
    const name = header.name.toLowerCase();
    if (name === "authorization") {
      const value = header.value.trim().toLowerCase();
      if (value.startsWith("basic")) return { type: "basic" };
      return { type: "bearer" };
    }
    if (API_KEY_HEADER.test(header.name)) return { type: "apikey", name: header.name, in: "header" };
  }
  return null;
}

export function queryAuth(query: SampleParam[]): SampleAuth | null {
  const found = query.find((param) => API_KEY_QUERY.test(param.name));
  return found ? { type: "apikey", name: found.name, in: "query" } : null;
}

export function usableMethod(method: string): string {
  const upper = method.trim().toUpperCase();
  return METHODS.has(upper) ? upper : "";
}

export function mostCommon(values: string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best = "";
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

export function collectionDocument(collection: SampleCollection): JsonMap | null {
  const requests = collection.requests.filter((request) => usableMethod(request.method) && request.path.startsWith("/"));
  if (!requests.length) return null;
  const server = mostCommon(requests.map((request) => request.server));
  const examples = collection.examples !== false;
  const statics = staticHeaders(requests);
  const schemes: JsonMap = {};
  const taken = new Set<string>();
  const keys = new Set<string>();
  const operations: OperationDraft[] = [];
  const register = (auth: SampleAuth) => {
    const key = schemeKey(auth);
    schemes[key] ??= schemeOf(auth);
    return key;
  };
  const docAuth = collection.auth ?? mostCommonAuth(requests);
  if (docAuth) register(docAuth);
  for (const request of requests) {
    const method = usableMethod(request.method);
    const key = `${method} ${request.path}`;
    if (keys.has(key)) continue;
    keys.add(key);
    const auth = request.auth === undefined ? docAuth : request.auth;
    const authNames = new Set<string>();
    if (auth?.type === "apikey") authNames.add(auth.name.toLowerCase());
    const parameters: JsonMap[] = [];
    const seen = new Set<string>();
    const add = (param: SampleParam, location: "path" | "query" | "header") => {
      const id = `${location}:${param.name.toLowerCase()}`;
      if (!param.name || seen.has(id)) return;
      seen.add(id);
      parameters.push(parameterOf(param, location, examples));
    };
    const declaredPath = new Map(request.pathParams.map((param) => [param.name, param]));
    for (const match of request.path.matchAll(/\{([^{}]+)\}/g)) {
      const name = match[1]!;
      add(declaredPath.get(name) ?? { name, value: "", description: "", required: true }, "path");
    }
    for (const param of request.query) {
      if (authNames.has(param.name.toLowerCase()) || (auth?.type === "apikey" && auth.in === "query" && API_KEY_QUERY.test(param.name)))
        continue;
      add(param, "query");
    }
    for (const header of request.headers) {
      const lower = header.name.toLowerCase();
      if (SKIPPED_HEADERS.has(lower) || statics.has(lower) || authNames.has(lower) || API_KEY_HEADER.test(header.name)) continue;
      if (lower.startsWith("sec-") || lower.startsWith(":")) continue;
      add(header, "header");
    }
    const operation: JsonMap = {
      operationId: uniqueName(request.name || `${method} ${request.path}`, taken),
      summary: clip(request.name || `${method} ${request.path}`, 200),
    };
    if (request.description) operation.description = clip(request.description, 4_000);
    if (request.tags.length) operation.tags = request.tags.slice(0, 1);
    if (parameters.length) operation.parameters = parameters;
    if (request.body && method !== "GET") {
      const { requestBody, extension } = bodyParts(request.body, examples);
      operation.requestBody = requestBody;
      if (extension) operation["x-llmhub-body"] = extension;
    }
    operation.responses = responsesOf(request.responses, examples);
    if (!sameAuth(auth, docAuth)) operation.security = auth ? [{ [register(auth)]: [] }] : [];
    operations.push({ method, path: request.path, operation });
  }
  const extensions: JsonMap = {};
  if (statics.size) {
    const headers: JsonMap = {};
    for (const request of requests) {
      for (const header of request.headers) {
        const lower = header.name.toLowerCase();
        if (statics.has(lower) && !(header.name in headers) && !SKIPPED_HEADERS.has(lower)) headers[header.name] = statics.get(lower)!;
      }
    }
    if (Object.keys(headers).length) extensions["x-llmhub-headers"] = headers;
  }
  return documentOf({
    title: collection.title,
    description: collection.description,
    servers: server ? [server] : [],
    operations,
    securitySchemes: schemes,
    security: docAuth ? [{ [schemeKey(docAuth)]: [] }] : [],
    tags: collection.tags,
    extensions,
  });
}

function mostCommonAuth(requests: SampleRequest[]): SampleAuth | null {
  const found = requests.map((request) => request.auth).filter((auth): auth is SampleAuth => Boolean(auth));
  if (!found.length || found.length < requests.length / 2) return null;
  const key = mostCommon(found.map((auth) => JSON.stringify(auth)));
  return key ? (JSON.parse(key) as SampleAuth) : null;
}

export function jsonSamples(raw: string): unknown[] {
  const prepared = raw.replace(/([:[,]\s*)\{\{[^{}]*\}\}/g, "$1null");
  try {
    return [JSON.parse(prepared)];
  } catch {
    return [];
  }
}

export function bodyFromText(contentType: string, raw: string, language = ""): SampleBody | null {
  const type = contentType.toLowerCase();
  const trimmed = raw.trim();
  if (!trimmed && !type) return null;
  if (/json/.test(type) || language === "json" || (!type && /^[[{]/.test(trimmed))) {
    const samples = trimmed ? jsonSamples(trimmed) : [];
    return { kind: "json", contentType: /json/.test(type) ? type.split(";")[0]!.trim() : "application/json", samples };
  }
  if (/xml/.test(type) || language === "xml" || /^<\?xml|^<[A-Za-z]/.test(trimmed))
    return { kind: "xml", contentType: /xml/.test(type) ? type.split(";")[0]!.trim() : "application/xml" };
  if (/x-www-form-urlencoded/.test(type)) {
    const fields: SampleField[] = [];
    for (const pair of trimmed.split("&")) {
      if (!pair) continue;
      const at = pair.indexOf("=");
      const name = decodeSafe(at >= 0 ? pair.slice(0, at) : pair);
      if (name) fields.push({ name, value: decodeSafe(at >= 0 ? pair.slice(at + 1) : ""), description: "", required: false, file: false });
    }
    return { kind: "form", fields };
  }
  if (/octet-stream|^image\/|^audio\/|^video\/|pdf/.test(type)) return { kind: "binary", contentType: type.split(";")[0]!.trim() };
  return trimmed || type ? { kind: "text", contentType: type.split(";")[0]!.trim() || "text/plain" } : null;
}

export function variablesOf(entries: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const map = asMap(entry);
      const key = typeof map?.key === "string" ? map.key : typeof map?.name === "string" ? map.name : "";
      const value = map?.value ?? map?.currentValue ?? map?.initialValue;
      if (key && (typeof value === "string" || typeof value === "number") && map?.disabled !== true) out.set(key, String(value));
    }
    return out;
  }
  const map = asMap(entries);
  if (map) {
    for (const [key, value] of Object.entries(map)) if (typeof value === "string" || typeof value === "number") out.set(key, String(value));
  }
  return out;
}
