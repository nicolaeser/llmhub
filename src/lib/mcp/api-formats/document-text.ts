import { apiFormatOf, convertApiDocument, type ApiFormat } from "@/lib/mcp/api-formats";
import { readApiDocument } from "@/lib/mcp/openapi";
import type { JsonMap } from "@/types/gateway";

export type ApiDocumentText = { document: JsonMap; text: string; format: ApiFormat | "openapi"; converted: boolean };

export function apiDocumentText(source: string, url = "", skip: readonly ApiFormat[] = []): ApiDocumentText | null {
  const fenced = source.trim().match(/^```[A-Za-z]*\s*\n([\s\S]*?)\n?```$/);
  const unwrapped = (fenced?.[1] ?? source).trim();
  const format = apiFormatOf(unwrapped);
  if (format) {
    if (skip.includes(format)) return null;
    const document = convertApiDocument(unwrapped, { url: url || undefined });
    return document ? { document, text: JSON.stringify(document, null, 1), format, converted: true } : null;
  }
  const document = readApiDocument(source);
  return document ? { document, text: source, format: "openapi", converted: false } : null;
}
