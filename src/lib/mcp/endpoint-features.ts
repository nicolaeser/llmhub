import type { JsonMap } from "@/types/gateway";
import type { McpListenFilter, McpLogLevel, McpPage } from "@/types/mcp";

export const ANNOTATIONS_SINCE = "2025-03-26";
export const AUDIO_SINCE = "2025-03-26";
export const COMPLETIONS_CAPABILITY_SINCE = "2025-03-26";
export const STRUCTURED_SINCE = "2025-06-18";
export const RESOURCE_LINK_SINCE = "2025-06-18";
export const ICONS_SINCE = "2025-11-25";
export const ELICITATION_MODE_SINCE = "2025-11-25";

export const MCP_LIST_PAGE_SIZE = 100;
export const MCP_TOOLS_PAGE_SIZE = 200;

export const LOG_LEVELS: readonly McpLogLevel[] = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"];

const CURSOR_PREFIX = "o";
const MAX_CURSOR = 512;

export function since(version: string, feature: string): boolean {
  return Boolean(version) && version >= feature;
}

export function isLogLevel(value: unknown): value is McpLogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

export function logLevelPasses(level: McpLogLevel, threshold: McpLogLevel | null): boolean {
  return threshold !== null && LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(threshold);
}

export function offsetCursor(offset: number): string {
  return Buffer.from(`${CURSOR_PREFIX}:${offset}`).toString("base64url");
}

export function cursorOffset(cursor: unknown): number | null {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  if (typeof cursor !== "string" || cursor.length > MAX_CURSOR) return null;
  const [prefix, raw, extra] = Buffer.from(cursor, "base64url").toString("utf8").split(":");
  if (prefix !== CURSOR_PREFIX || extra !== undefined || !/^\d{1,9}$/.test(raw ?? "")) return null;
  return Number(raw);
}

export function pageOf(items: JsonMap[], offset: number, size: number): McpPage {
  const slice = items.slice(offset, offset + size);
  return offset + size < items.length ? { items: slice, nextCursor: offsetCursor(offset + size) } : { items: slice };
}

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function without(map: JsonMap, keys: string[]): JsonMap {
  const out: JsonMap = { ...map };
  for (const key of keys) delete out[key];
  return out;
}

export function adaptToolCard(card: JsonMap, version: string): JsonMap {
  const dropped: string[] = [];
  if (!since(version, STRUCTURED_SINCE)) dropped.push("outputSchema");
  if (!since(version, ICONS_SINCE)) dropped.push("icons");
  if (!since(version, ANNOTATIONS_SINCE)) dropped.push("annotations");
  return dropped.length ? without(card, dropped) : card;
}

export function adaptListed(item: JsonMap, version: string): JsonMap {
  return since(version, ICONS_SINCE) ? item : without(item, ["icons"]);
}

function linkText(item: JsonMap): JsonMap {
  const label = [item.title, item.name, item.uri].filter((part) => typeof part === "string" && part).join(" ");
  return { type: "text", text: `[resource link${label ? `: ${label}` : ""}]` };
}

export function adaptContent(item: unknown, version: string): JsonMap | null {
  const map = asMap(item);
  if (!map || typeof map.type !== "string") return null;
  if (map.type === "resource_link" && !since(version, RESOURCE_LINK_SINCE)) return linkText(map);
  if (map.type === "audio" && !since(version, AUDIO_SINCE)) {
    return { type: "text", text: `[audio omitted${typeof map.mimeType === "string" ? `: ${map.mimeType}` : ""}]` };
  }
  return ["text", "image", "audio", "resource", "resource_link"].includes(map.type) ? map : null;
}

export function adaptToolResult(result: JsonMap, version: string): JsonMap {
  const content = (Array.isArray(result.content) ? result.content : []).flatMap((item) => {
    const adapted = adaptContent(item, version);
    return adapted ? [adapted] : [];
  });
  const out: JsonMap = { ...result, content };
  if (!since(version, STRUCTURED_SINCE)) delete out.structuredContent;
  return out;
}

export function adaptPromptResult(result: JsonMap, version: string): JsonMap {
  const messages = (Array.isArray(result.messages) ? result.messages : []).flatMap((item) => {
    const message = asMap(item);
    const content = adaptContent(message?.content, version);
    return message && content ? [{ ...message, content }] : [];
  });
  return { ...result, messages };
}

export function listenFilterOf(raw: unknown): McpListenFilter {
  const map = asMap(raw) ?? {};
  const uris = Array.isArray(map.resourceSubscriptions)
    ? map.resourceSubscriptions.filter((uri): uri is string => typeof uri === "string" && uri.length > 0 && uri.length <= 2_048)
    : [];
  return {
    ...(map.toolsListChanged === true ? { toolsListChanged: true } : {}),
    ...(map.promptsListChanged === true ? { promptsListChanged: true } : {}),
    ...(map.resourcesListChanged === true ? { resourcesListChanged: true } : {}),
    ...(uris.length ? { resourceSubscriptions: [...new Set(uris)] } : {}),
  };
}
