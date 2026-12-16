import { basePathOf } from "@/lib/mcp/base-url";
import { cleanParamName, cleanToolName, normalizeTool } from "@/lib/mcp/hosted";
import { importOpenApi } from "@/lib/mcp/openapi";
import { MCP_ACTIONS, hostedToolSchema } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type { HostedTool } from "@/types/mcp";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const PARAM_LOCATIONS = ["path", "query", "header", "cookie"] as const;
const OPERATION_KEYS = ["summary", "description", "parameters", "requestBody", "responses", "deprecated"] as const;
const EXTENSION = /^x-llmhub-[a-z-]+$/;
const QUERY_NAME = /^[A-Za-z0-9_.\-[\]]{1,64}$/;

const SCHEMA_OBJECT: JsonMap = { type: "object" };

const PARAMETER_SCHEMA: JsonMap = {
  type: "object",
  properties: {
    name: { type: "string" },
    in: { type: "string", enum: [...PARAM_LOCATIONS] },
    required: { type: "boolean" },
    description: { type: "string" },
    style: { type: "string", enum: ["form", "simple", "spaceDelimited", "pipeDelimited", "deepObject"] },
    explode: { type: "boolean" },
    schema: SCHEMA_OBJECT,
    example: {},
  },
  required: ["name", "in"],
};

const OPERATION_SCHEMA: JsonMap = {
  type: "object",
  properties: {
    operation: { type: "string" },
    name: { type: "string" },
    action: { type: "string", enum: [...MCP_ACTIONS] },
    method: { type: "string", enum: [...METHODS, ...METHODS.map((method) => method.toUpperCase())] },
    path: { type: "string" },
    summary: { type: "string" },
    description: { type: "string" },
    parameters: { type: "array", items: PARAMETER_SCHEMA },
    requestBody: SCHEMA_OBJECT,
    responses: SCHEMA_OBJECT,
    "x-llmhub-body": SCHEMA_OBJECT,
    "x-llmhub-pagination": SCHEMA_OBJECT,
    "x-llmhub-items": { type: "string" },
  },
  required: ["operation", "name", "method", "path"],
};

export const DRAFT_RESPONSE_FORMAT: JsonMap = {
  type: "json_schema",
  json_schema: {
    name: "mcp_tool_batch",
    strict: false,
    schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        baseUrl: { type: "string" },
        internal: { type: "boolean" },
        authType: { type: "string", enum: ["none", "bearer", "basic", "header", "query"] },
        authHeader: { type: "string" },
        notes: { type: "string" },
        operations: { type: "array", items: OPERATION_SCHEMA },
        skipped: {
          type: "array",
          items: {
            type: "object",
            properties: { operation: { type: "string" }, reason: { type: "string" } },
            required: ["operation", "reason"],
          },
        },
      },
      required: ["operations", "skipped"],
    },
  },
};

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function isOperationEntry(raw: unknown): boolean {
  const entry = asMap(raw);
  if (!entry || asMap(entry.inputSchema)) return false;
  return OPERATION_KEYS.some((key) => key in entry) || Object.keys(entry).some((key) => EXTENSION.test(key));
}

function locate(raw: string, baseUrl: string): { path: string; query: string[] } | null {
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
  value = value.replace(/\{([^{}]*)\}/g, (_match, inner: string) => `{${cleanParamName(inner)}}`);
  return { path: value, query };
}

function parametersOf(entry: JsonMap, path: string, query: string[]): JsonMap[] {
  const listed: JsonMap[] = (Array.isArray(entry.parameters) ? entry.parameters : []).flatMap((raw) => {
    const parameter = asMap(raw);
    const place = text(parameter?.in).toLowerCase();
    if (!parameter || !text(parameter.name) || !PARAM_LOCATIONS.some((location) => location === place)) return [];
    const name = place === "path" ? cleanParamName(text(parameter.name)) : text(parameter.name);
    return [{ ...parameter, name, in: place, ...(place === "path" ? { required: true } : {}) }];
  });
  const has = (name: string, place: string) => listed.some((parameter) => parameter.name === name && parameter.in === place);
  for (const match of path.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g)) {
    if (!has(match[1]!, "path")) listed.push({ name: match[1]!, in: "path", required: true, schema: { type: "string" } });
  }
  for (const name of query) {
    if (!has(name, "query")) listed.push({ name, in: "query", required: false, schema: { type: "string" } });
  }
  return listed;
}

export function operationDocument(entry: JsonMap, baseUrl: string): { document: JsonMap; path: string; method: string } | null {
  const method = METHODS.find((verb) => verb === text(entry.method).toLowerCase());
  const located = locate(text(entry.path), baseUrl);
  if (!method || !located) return null;
  const operation: JsonMap = {};
  for (const key of OPERATION_KEYS) if (entry[key] !== undefined) operation[key] = entry[key];
  for (const [key, value] of Object.entries(entry)) if (EXTENSION.test(key)) operation[key] = value;
  const name = text(entry.name);
  if (name) operation.operationId = cleanToolName(name);
  operation.parameters = parametersOf(entry, located.path, located.query);
  if (!asMap(operation.responses)) operation.responses = { "200": { description: "OK" } };
  if (!asMap(operation.requestBody)) delete operation.requestBody;
  const document: JsonMap = {
    openapi: "3.1.0",
    info: { title: "draft", version: "1" },
    paths: { [located.path]: { [method]: operation } },
  };
  if (/^https?:\/\/[^/]/i.test(baseUrl)) document.servers = [{ url: baseUrl }];
  return { document, path: located.path, method };
}

export function compileOperation(entry: JsonMap, baseUrl: string): HostedTool | null {
  const wrapped = operationDocument(entry, baseUrl);
  if (!wrapped) return null;
  let tool: HostedTool | undefined;
  try {
    tool = importOpenApi(wrapped.document, "", /^https?:\/\/[^/]/i.test(baseUrl) ? { given: baseUrl } : {}).tools[0];
  } catch {
    return null;
  }
  if (!tool) return null;
  const wanted = text(entry.action ?? entry["x-llmhub-action"]).toLowerCase();
  const action = MCP_ACTIONS.find((candidate) => candidate === wanted);
  const named = text(entry.name) ? cleanToolName(text(entry.name)) : tool.name;
  const parsed = hostedToolSchema.safeParse({ ...tool, name: named, ...(action ? { action } : {}) });
  return parsed.success ? parsed.data : null;
}

export function readOperationEntry(raw: unknown, baseUrl: string): HostedTool | null {
  const entry = asMap(raw);
  if (!entry) return null;
  return isOperationEntry(entry) ? compileOperation(entry, baseUrl) : normalizeTool(entry, baseUrl);
}

export function answerEntries(whole: JsonMap): unknown[] {
  return [...(Array.isArray(whole.operations) ? whole.operations : []), ...(Array.isArray(whole.tools) ? whole.tools : [])];
}
