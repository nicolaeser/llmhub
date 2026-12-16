import { introspectionToOpenApi, isIntrospection, looksLikeSdl, sdlToOpenApi } from "@/lib/mcp/api-formats/graphql";
import { harToOpenApi, isHar } from "@/lib/mcp/api-formats/har";
import { insomniaV4ToOpenApi, insomniaV5ToOpenApi, isInsomniaV4, isInsomniaV5 } from "@/lib/mcp/api-formats/insomnia";
import { csdlToOpenApi, looksLikeCsdl } from "@/lib/mcp/api-formats/odata";
import { isOpenRpc, openRpcToOpenApi } from "@/lib/mcp/api-formats/openrpc";
import { isPostman, postmanToOpenApi } from "@/lib/mcp/api-formats/postman";
import { MAX_SOURCE_CHARS, parseJsonSafe, parseYamlSafe, type ConvertOptions } from "@/lib/mcp/api-formats/shared";
import type { JsonMap } from "@/types/gateway";

export type ApiFormat = "postman" | "insomnia" | "har" | "graphql" | "odata" | "openrpc";

type Detected = { format: ApiFormat; convert: (options: ConvertOptions) => JsonMap | null };

function structured(value: unknown): Detected | null {
  if (isPostman(value)) return { format: "postman", convert: () => postmanToOpenApi(value) };
  if (isInsomniaV4(value)) return { format: "insomnia", convert: () => insomniaV4ToOpenApi(value) };
  if (isInsomniaV5(value)) return { format: "insomnia", convert: () => insomniaV5ToOpenApi(value) };
  if (isHar(value)) return { format: "har", convert: () => harToOpenApi(value) };
  if (isOpenRpc(value)) return { format: "openrpc", convert: (options) => openRpcToOpenApi(value, options.url) };
  if (isIntrospection(value)) return { format: "graphql", convert: (options) => introspectionToOpenApi(value, options.url) };
  return null;
}

function detect(source: string): Detected | null {
  if (!source || source.length > MAX_SOURCE_CHARS) return null;
  const head = source.trimStart();
  const first = head[0];
  if (first === "{") return structured(parseJsonSafe(head.trimEnd()));
  if (first === "<") return looksLikeCsdl(head) ? { format: "odata", convert: (options) => csdlToOpenApi(head, options.url) } : null;
  if (/^type:\s*["']?collection\.insomnia\.rest\/5/m.test(head.slice(0, 2_000)) || /^openrpc:\s*["']?\d/m.test(head.slice(0, 2_000))) {
    return structured(parseYamlSafe(head));
  }
  if (looksLikeSdl(head)) return { format: "graphql", convert: (options) => sdlToOpenApi(head, options.url) };
  return null;
}

export function apiFormatOf(source: string): ApiFormat | null {
  return detect(source)?.format ?? null;
}

export function convertApiValue(value: unknown, options: ConvertOptions = {}): JsonMap | null {
  const detected = structured(value);
  if (!detected || options.skip?.includes(detected.format)) return null;
  try {
    return detected.convert(options);
  } catch {
    return null;
  }
}

export function convertApiDocument(source: string, options: ConvertOptions = {}): JsonMap | null {
  const detected = detect(source);
  if (!detected || options.skip?.includes(detected.format)) return null;
  try {
    return detected.convert(options);
  } catch {
    return null;
  }
}
