import { asList, asMap, clip, documentOf, originOf, snakeName, text, uniqueName, type OperationDraft } from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

const MAX_METHODS = 1_000;
const MAX_REF_HOPS = 8;
const READ_WORD =
  /^(?:get|list|search|find|lookup|query|count|check|validate|verify|read|fetch|show|describe|estimate|call|info|status|version|ping|health)$/;
const DELETE_WORD = /^(?:delete|remove|destroy|purge|drop|cancel|revoke)$/;

export function isOpenRpc(value: unknown): value is JsonMap {
  const root = asMap(value);
  return Boolean(root && typeof root.openrpc === "string" && Array.isArray(root.methods));
}

function resolve(root: JsonMap, value: unknown): JsonMap | null {
  let node = asMap(value);
  for (let hop = 0; node && typeof node.$ref === "string" && hop < MAX_REF_HOPS; hop += 1) {
    const ref = node.$ref;
    if (!ref.startsWith("#/components/contentDescriptors/") && !ref.startsWith("#/components/examplePairings/")) return node;
    const [, , group, name] = ref.split("/");
    node = asMap(asMap(asMap(root.components)?.[group!])?.[decodeURIComponent(name ?? "")]);
  }
  return node;
}

function actionOf(method: string): string {
  const words = snakeName(method).split("_");
  if (words.some((word) => DELETE_WORD.test(word))) return "delete";
  return words.some((word) => READ_WORD.test(word)) ? "read" : "write";
}

function endpointOf(root: JsonMap, url: string | undefined): { server: string; path: string } {
  const declared = text(asMap(asList(root.servers)[0])?.url);
  const candidate =
    declared && URL.canParse(declared)
      ? declared
      : declared.startsWith("/") && url && URL.canParse(declared, url)
        ? new URL(declared, url).href
        : "";
  if (candidate && originOf(candidate)) {
    const parsed = new URL(candidate);
    return { server: parsed.origin, path: parsed.pathname.replace(/\/+$/, "") || "/rpc" };
  }
  return { server: "", path: declared.startsWith("/") ? declared.replace(/\/+$/, "") || "/rpc" : "/rpc" };
}

export function openRpcToOpenApi(root: JsonMap, url?: string): JsonMap | null {
  const info = asMap(root.info) ?? {};
  const { server, path } = endpointOf(root, url);
  const taken = new Set<string>();
  const operations: OperationDraft[] = [];
  for (const raw of asList(root.methods).slice(0, MAX_METHODS)) {
    const method = resolve(root, raw);
    const name = text(method?.name);
    if (!method || !name || /[\s#]/.test(name)) continue;
    const properties: JsonMap = {};
    const required: string[] = [];
    for (const rawParam of asList(method.params)) {
      const param = resolve(root, rawParam);
      const paramName = text(param?.name);
      if (!param || !paramName) continue;
      const schema: JsonMap = { ...(asMap(param.schema) ?? {}) };
      const note = text(param.description) || text(param.summary);
      if (note && !schema.description) schema.description = clip(note, 300);
      properties[paramName] = schema;
      if (param.required === true) required.push(paramName);
    }
    const body: JsonMap = { type: "object", properties };
    if (required.length) body.required = required;
    const result = resolve(root, method.result);
    const byPosition = text(method.paramStructure) === "by-position";
    const description = [text(method.description), byPosition ? "The server expects positional parameters; they are sent by name." : ""]
      .filter(Boolean)
      .join("\n\n");
    const tag = text(asMap(resolve(root, asList(method.tags)[0]))?.name);
    const operation: JsonMap = {
      operationId: uniqueName(name, taken),
      summary: clip(text(method.summary) || name, 200),
      requestBody: { required: required.length > 0, content: { "application/json": { schema: body } } },
      responses: {
        "200": {
          description: "JSON-RPC response",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  jsonrpc: { type: "string" },
                  id: {},
                  result: asMap(result?.schema) ?? {},
                  error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" } } },
                },
              },
            },
          },
        },
      },
      "x-llmhub-body": { fixed: { jsonrpc: "2.0", method: name, id: 1 }, into: "params" },
      "x-llmhub-action": method.deprecated === true ? "write" : actionOf(name),
    };
    if (description) operation.description = clip(description, 4_000);
    if (tag) operation.tags = [tag];
    operations.push({ method: "POST", path: `${path}#${name}`, operation });
  }
  const schemas = asMap(asMap(root.components)?.schemas) ?? {};
  return documentOf({
    title: text(info.title) || "JSON-RPC API",
    description: text(info.description) || "Converted from an OpenRPC document. Every method is one operation posted to the JSON-RPC endpoint.",
    servers: server ? [server] : [],
    operations,
    schemas,
    extensions: { "x-llmhub-format": "openrpc" },
  });
}
