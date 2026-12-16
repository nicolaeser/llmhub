import { authHeaderNames } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type {
  HostedBodyEncoding,
  HostedParam,
  HostedResponseKind,
  HostedSpec,
  HostedTool,
  McpDraftServer,
} from "@/types/mcp";

export type OpenApiExportServer = Pick<McpDraftServer, "name" | "description" | "baseUrl" | "authType" | "authHeader">;

const PATH_PARAM = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const BODY_MEDIA: Record<HostedBodyEncoding, string> = {
  json: "application/json",
  form: "application/x-www-form-urlencoded",
  multipart: "multipart/form-data",
  xml: "application/xml",
  text: "text/plain",
  binary: "application/octet-stream",
};
const RESPONSE_MEDIA: Record<HostedResponseKind, string> = {
  json: "application/json",
  text: "text/plain",
  binary: "application/octet-stream",
};
const IGNORED_HEADER_PARAMS = new Set(["accept", "content-type", "authorization"]);
const SECURITY_NAME = "hostedAuth";

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function mediaOf(value: string): string {
  return value.split(",")[0]!.split(";")[0]!.trim() || value;
}

function securityScheme(server: OpenApiExportServer): JsonMap | null {
  switch (server.authType) {
    case "bearer":
      return { type: "http", scheme: "bearer" };
    case "basic":
      return { type: "http", scheme: "basic" };
    case "header":
      return server.authHeader ? { type: "apiKey", in: "header", name: server.authHeader } : null;
    case "query":
      return server.authHeader ? { type: "apiKey", in: "query", name: server.authHeader } : null;
    default:
      return null;
  }
}

type Placement = { params: HostedParam[]; bodyArgs: string[] };

function placementOf(tool: HostedTool): Placement {
  const properties = asMap(tool.inputSchema.properties) ?? {};
  const pathArgs = [...new Set([...tool.path.matchAll(PATH_PARAM)].map((match) => match[1]!))];
  const explicit = new Map((tool.params ?? []).map((param) => [param.arg, param]));
  const params: HostedParam[] = [];
  for (const arg of pathArgs) {
    const given = explicit.get(arg);
    params.push(given?.in === "path" ? given : { arg, name: arg, in: "path" });
  }
  for (const param of tool.params ?? []) {
    if (!pathArgs.includes(param.arg) && param.in !== "path") params.push(param);
  }
  const placed = new Set(params.map((param) => param.arg));
  const queried = new Set(tool.query);
  const readMethod = tool.method === "GET" || tool.method === "DELETE";
  const bodyArgs: string[] = [];
  for (const arg of Object.keys(properties)) {
    if (placed.has(arg) || tool.body?.root === arg) continue;
    if (queried.has(arg) || readMethod || tool.body?.root) params.push({ arg, name: arg, in: "query" });
    else bodyArgs.push(arg);
  }
  return { params, bodyArgs };
}

function parameterOf(param: HostedParam, schema: unknown, required: boolean): JsonMap {
  const field = asMap(schema) ?? { type: "string" };
  const out: JsonMap = { name: param.in === "path" ? param.arg : param.name, in: param.in, required: param.in === "path" || required };
  if (typeof field.description === "string" && field.description) out.description = field.description;
  if (param.style === "json") out.content = { "application/json": { schema: field } };
  else out.schema = field;
  if (param.style && param.style !== "json" && param.style !== "form") out.style = param.style;
  if (param.explode !== undefined && param.style !== "json") out.explode = param.explode;
  if (param.in !== "path" && param.name !== param.arg) out["x-llmhub-arg"] = param.arg;
  return out;
}

function staticHeaderParams(headers: Record<string, string> | undefined): JsonMap[] {
  return Object.entries(headers ?? {})
    .filter(([name]) => !IGNORED_HEADER_PARAMS.has(name.toLowerCase()))
    .map(([name, value]) => ({ name, in: "header", required: true, schema: { type: "string", enum: [value] } }));
}

function fileSchema(schema: unknown): JsonMap {
  const field = asMap(schema) ?? {};
  const description = typeof field.description === "string" && field.description ? { description: field.description } : {};
  const file = { type: "string", format: "binary" };
  return field.type === "array" ? { type: "array", items: file, ...description } : { ...file, ...description };
}

function rootSchema(encoding: HostedBodyEncoding, schema: unknown): JsonMap {
  const field = asMap(schema) ?? {};
  if (encoding === "binary") return fileSchema(field);
  if (encoding === "text" || encoding === "xml") {
    return { type: "string", ...(typeof field.description === "string" && field.description ? { description: field.description } : {}) };
  }
  return field;
}

function requestBodyOf(tool: HostedTool, bodyArgs: string[]): JsonMap | null {
  const properties = asMap(tool.inputSchema.properties) ?? {};
  const required = new Set(names(tool.inputSchema.required));
  const body = tool.body;
  const encoding = body?.encoding ?? "json";
  const media = body?.contentType ?? BODY_MEDIA[encoding];
  const open = tool.inputSchema.additionalProperties === true;
  if (body?.root) {
    const schema = rootSchema(encoding, properties[body.root]);
    return {
      required: required.has(body.root),
      content: { [media]: { schema: body.root === "body" || body.root === "items" ? schema : { ...schema, "x-llmhub-arg": body.root } } },
    };
  }
  if (!bodyArgs.length && !open && !body) return null;
  const files = new Set(body?.files ?? []);
  const wireProperties: JsonMap = {};
  const wireRequired: string[] = [];
  for (const arg of bodyArgs) {
    const wire = body?.fields?.[arg] ?? arg;
    const field = files.has(arg) ? fileSchema(properties[arg]) : { ...(asMap(properties[arg]) ?? {}) };
    if (wire !== arg) field["x-llmhub-arg"] = arg;
    wireProperties[wire] = field;
    if (required.has(arg)) wireRequired.push(wire);
  }
  const args: JsonMap = { type: "object", properties: wireProperties };
  if (wireRequired.length) args.required = wireRequired;
  if (open) args.additionalProperties = true;
  const fixed = body?.fixed ?? {};
  const constants = Object.fromEntries(Object.entries(fixed).map(([key, value]) => [key, { const: value }]));
  let schema: JsonMap = args;
  if (body?.into) {
    schema = {
      type: "object",
      properties: { ...constants, [body.into]: args },
      required: [...Object.keys(constants), ...(wireRequired.length ? [body.into] : [])],
    };
  } else if (Object.keys(constants).length) {
    schema = { ...args, properties: { ...constants, ...wireProperties }, required: [...Object.keys(constants), ...wireRequired] };
  }
  return { required: wireRequired.length > 0, content: { [media]: { schema } } };
}

function responsesOf(tool: HostedTool): JsonMap {
  const response = tool.response;
  const kind = response?.kind ?? "json";
  const media = response?.accept ? mediaOf(response.accept) : RESPONSE_MEDIA[kind];
  const schema =
    response?.outputSchema ??
    (kind === "binary" ? { type: "string", format: "binary" } : kind === "text" ? { type: "string" } : {});
  const out: JsonMap = { description: "Successful response", content: { [media]: { schema } } };
  if (response?.headers?.length) {
    out.headers = Object.fromEntries(response.headers.map((name) => [name, { schema: { type: "string" } }]));
  }
  return { "200": out };
}

function operationOf(tool: HostedTool): JsonMap {
  const properties = asMap(tool.inputSchema.properties) ?? {};
  const required = new Set(names(tool.inputSchema.required));
  const { params, bodyArgs } = placementOf(tool);
  const parameters = [
    ...params.map((param) => parameterOf(param, properties[param.arg], required.has(param.arg))),
    ...staticHeaderParams(tool.headers),
  ];
  const operation: JsonMap = { operationId: tool.name };
  if (tool.title) operation.summary = tool.title;
  if (tool.description) operation.description = tool.description;
  if (parameters.length) operation.parameters = parameters;
  const requestBody = tool.method === "GET" ? null : requestBodyOf(tool, bodyArgs);
  if (requestBody) operation.requestBody = requestBody;
  operation.responses = responsesOf(tool);
  operation["x-llmhub-action"] = tool.action;
  if (tool.body?.into || tool.body?.fixed) {
    operation["x-llmhub-body"] = { ...(tool.body.into ? { into: tool.body.into } : {}), ...(tool.body.fixed ? { fixed: tool.body.fixed } : {}) };
  }
  if (tool.response?.items !== undefined) operation["x-llmhub-items"] = tool.response.items;
  if (tool.response?.pagination) operation["x-llmhub-pagination"] = tool.response.pagination;
  if (tool.headers && Object.keys(tool.headers).length) operation["x-llmhub-headers"] = tool.headers;
  if (tool.examples?.length) operation["x-llmhub-examples"] = tool.examples;
  return operation;
}

export function exportOpenApi(server: OpenApiExportServer, spec: HostedSpec): JsonMap {
  const paths: JsonMap = {};
  for (const tool of spec.tools) {
    const verb = tool.method.toLowerCase();
    const key = asMap(paths[tool.path])?.[verb] ? `${tool.path}#${tool.name}` : tool.path;
    paths[key] = { ...(asMap(paths[key]) ?? {}), [verb]: operationOf(tool) };
  }
  const info: JsonMap = { title: server.name || "API", version: "1.0.0" };
  if (server.description) info.description = server.description;
  const document: JsonMap = { openapi: "3.1.0", info };
  if (server.baseUrl) document.servers = [{ url: server.baseUrl }];
  const names = server.authType === "header" ? authHeaderNames(server.authHeader) : [];
  if (names.length > 1) {
    const schemes = Object.fromEntries(names.map((name, index) => [`${SECURITY_NAME}${index + 1}`, { type: "apiKey", in: "header", name }]));
    document.components = { securitySchemes: schemes };
    document.security = [Object.fromEntries(Object.keys(schemes).map((key) => [key, []]))];
  } else {
    const scheme = securityScheme(server);
    if (scheme) {
      document.components = { securitySchemes: { [SECURITY_NAME]: scheme } };
      document.security = [{ [SECURITY_NAME]: [] }];
    }
  }
  document.paths = paths;
  if (spec.headers && Object.keys(spec.headers).length) document["x-llmhub-headers"] = spec.headers;
  if (spec.session) document["x-llmhub-session"] = spec.session;
  return document;
}
