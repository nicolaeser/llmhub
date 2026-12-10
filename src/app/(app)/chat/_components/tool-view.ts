import { parseJsonOrNull } from "@/lib/utils/json";
import type { ChatToolPart } from "@/types/chat";

export type ToolKind = "search" | "image" | "tool";

export type SearchHit = { index: number; filename: string; text: string };

export type ToolText = { text: string; json: boolean };

export type ImageOutcome = { count: number; prompts: string[] };

type ListedServer = { name: string; description: string | null; needsSignIn: boolean; instance: string | null; instances: string[] };

const SHOWN_INSTANCES = 3;
const KNOWLEDGE_SERVER = "knowledge";
const IMAGE_TOOL = "generate_image";
const MASK = "••••••";
const SECRET_MIN_CHARS = 6;
const SECRET_WORDS = "password|passphrase|passwd|secret|token|api[-_ ]?key|authorization|cookie|credential|private[-_ ]?key";
const QUOTED = String.raw`(?:[^"\\]|\\.)`;
const SECRET_KEY = new RegExp(SECRET_WORDS, "i");
const SECRET_PAIR = new RegExp(
  String.raw`("${QUOTED}*(?:${SECRET_WORDS})${QUOTED}*"\s*:\s*")${QUOTED}{${SECRET_MIN_CHARS},}("?)`,
  "gi",
);
const RESULT_BLOCK = /<result\b([^>]*)>\n?([\s\S]*?)\n?<\/result>/g;
const INTERNAL_ATTRIBUTE = /\s(?:file_id|vector_store_id|store_id)="[^"]*"/g;
const MAX_QUERIES = 4;

export function toolKind(part: Pick<ChatToolPart, "server" | "tool">): ToolKind {
  if (part.server === KNOWLEDGE_SERVER) return "search";
  if (part.tool === IMAGE_TOOL) return "image";
  return "tool";
}

function masked(value: unknown, depth: number): unknown {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => masked(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      const secret = SECRET_KEY.test(key) && typeof inner === "string" && inner.length >= SECRET_MIN_CHARS;
      return [key, secret ? MASK : masked(inner, depth + 1)];
    }),
  );
}

export function maskSecrets(text: string): string {
  const trimmed = text.trim();
  const parsed = trimmed.startsWith("{") || trimmed.startsWith("[") ? parseJsonOrNull(trimmed) : null;
  if (parsed !== null && typeof parsed === "object") return JSON.stringify(masked(parsed, 0));
  return text.replace(SECRET_PAIR, (_match, head: string, tail: string) => `${head}${MASK}${tail}`);
}

function pretty(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  const parsed = parseJsonOrNull(trimmed);
  return parsed !== null && typeof parsed === "object" ? JSON.stringify(parsed, null, 2) : null;
}

export function toolArguments(raw: string): ToolText | null {
  if (!raw.trim() || raw.trim() === "{}") return null;
  const safe = maskSecrets(raw);
  const formatted = pretty(safe);
  return { text: formatted ?? safe, json: formatted !== null };
}

export function toolOutput(raw: string | null): ToolText | null {
  if (!raw?.trim()) return null;
  const clean = raw.replace(INTERNAL_ATTRIBUTE, "");
  const formatted = pretty(clean);
  return { text: formatted ?? clean, json: formatted !== null };
}

export function searchQueries(raw: string): string[] {
  const parsed = parseJsonOrNull(raw.trim());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  const list = Array.isArray(record.queries) ? record.queries : typeof record.query === "string" ? [record.query] : [];
  return list.flatMap((query) => (typeof query === "string" && query.trim() ? [query.trim()] : []));
}

export function searchPreview(raw: string): string {
  const queries = searchQueries(raw);
  const shown = queries.slice(0, MAX_QUERIES).join(" · ");
  return queries.length > MAX_QUERIES ? `${shown} · +${queries.length - MAX_QUERIES}` : shown;
}

function attribute(attributes: string, name: string): string {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(attributes);
  return match ? match[1] : "";
}

export function searchHits(output: string | null): SearchHit[] | null {
  if (!output) return null;
  const hits: SearchHit[] = [];
  for (const match of output.matchAll(RESULT_BLOCK)) {
    const position = Number.parseInt(attribute(match[1], "index"), 10);
    hits.push({
      index: Number.isFinite(position) && position > 0 ? position : hits.length + 1,
      filename: attribute(match[1], "filename"),
      text: match[2].trim(),
    });
  }
  return hits.length ? hits : null;
}

export function imageOutcome(output: string | null): ImageOutcome | null {
  const parsed = output ? parseJsonOrNull(output.trim()) : null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const images = (parsed as Record<string, unknown>).images;
  if (!Array.isArray(images)) return null;
  const prompts = images.flatMap((image) => {
    const revised = image && typeof image === "object" ? (image as Record<string, unknown>).revised_prompt : null;
    return typeof revised === "string" && revised.trim() ? [revised.trim()] : [];
  });
  return { count: images.length, prompts: [...new Set(prompts)] };
}

export function orderedServers<T extends ListedServer>(servers: readonly T[]): T[] {
  return [...servers].sort((a, b) => Number(a.needsSignIn) - Number(b.needsSignIn));
}

export function matchingServers<T extends ListedServer>(servers: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...servers];
  return servers.filter((server) =>
    [server.name, server.description ?? "", ...server.instances].some((text) => text.toLowerCase().includes(needle)),
  );
}

export function serverInstances(server: Pick<ListedServer, "instance" | "instances">): { names: string[]; more: number } {
  const names = server.instances.length > 1 ? server.instances : server.instance ? [server.instance] : [];
  return { names: names.slice(0, SHOWN_INSTANCES), more: Math.max(0, names.length - SHOWN_INSTANCES) };
}
