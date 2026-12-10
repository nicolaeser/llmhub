import { CHAT_DISPLAY_BYTES } from "@/lib/chat/constants";
import { parseJsonOrNull } from "@/lib/utils/json";
import type {
  ChatAttachment,
  ChatCitationPart,
  ChatMessage,
  ChatMessagePart,
  ChatReasoningPart,
  ChatToolPart,
} from "@/types/chat";

export type GalleryItem = { attachment: ChatAttachment; prompt: string | null };

export type ThreadBlock =
  | { kind: "text"; key: string; text: string; partIndex: number }
  | { kind: "reasoning"; key: string; part: ChatReasoningPart; partIndex: number }
  | { kind: "tool"; key: string; part: ChatToolPart; partIndex: number }
  | { kind: "images"; key: string; items: GalleryItem[] }
  | { kind: "files"; key: string; files: ChatAttachment[] };

export type CitationItem = Omit<ChatCitationPart, "type">;

export type DocumentKind = "pdf" | "sheet" | "document" | "code" | "text" | "image" | "generic";

export type DurationParts =
  | { unit: "ms"; value: number }
  | { unit: "s"; value: number }
  | { unit: "min"; minutes: number; seconds: number };

export type SuggestionId = "tools" | "knowledge" | "image" | "document" | "write" | "explain" | "code" | "plan";

export type SuggestionFeatures = { tools: number; knowledge: number; images: boolean; documents: boolean };

export type DayPart = "morning" | "afternoon" | "evening" | "night";

export type StreamStage = "thinking" | "reasoning" | "tool" | "writing";

export const MAX_SUGGESTIONS = 4;
const GENERIC_SUGGESTIONS: readonly SuggestionId[] = ["write", "explain", "code", "plan"];
const PREVIEW_KEYS = ["query", "prompt", "q", "search", "question", "input", "url", "path", "command", "name"];
const LONG_TEXT_CHARS = 1200;
const LONG_TEXT_LINES = 14;
const CUT_SLACK_BYTES = 8;
const ELLIPSIS = "…";

export function messageBlocks(parts: readonly ChatMessagePart[]): { blocks: ThreadBlock[]; citations: CitationItem[] } {
  const blocks: ThreadBlock[] = [];
  const citations = new Map<number, CitationItem>();
  parts.forEach((part, partIndex) => {
    const last = blocks[blocks.length - 1];
    if (part.type === "text") {
      if (part.text) blocks.push({ kind: "text", key: `text-${partIndex}`, text: part.text, partIndex });
    } else if (part.type === "reasoning") {
      blocks.push({ kind: "reasoning", key: `reasoning-${partIndex}`, part, partIndex });
    } else if (part.type === "tool") {
      blocks.push({ kind: "tool", key: `tool-${part.callId || partIndex}`, part, partIndex });
    } else if (part.type === "image") {
      const item = { attachment: part.attachment, prompt: part.prompt };
      if (last?.kind === "images") last.items.push(item);
      else blocks.push({ kind: "images", key: `images-${partIndex}`, items: [item] });
    } else if (part.type === "file") {
      if (last?.kind === "files") last.files.push(part.attachment);
      else blocks.push({ kind: "files", key: `files-${partIndex}`, files: [part.attachment] });
    } else if (!citations.has(part.index)) {
      citations.set(part.index, {
        index: part.index,
        title: part.title,
        source: part.source,
        url: part.url,
        snippet: part.snippet,
      });
    }
  });
  return { blocks, citations: [...citations.values()].sort((a, b) => a.index - b.index) };
}

export function userContent(parts: readonly ChatMessagePart[]): {
  text: string;
  images: GalleryItem[];
  documents: ChatAttachment[];
} {
  const images: GalleryItem[] = [];
  const documents: ChatAttachment[] = [];
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image") images.push({ attachment: part.attachment, prompt: part.prompt });
    else if (part.type === "file") {
      if (part.attachment.kind === "image") images.push({ attachment: part.attachment, prompt: null });
      else documents.push(part.attachment);
    }
  }
  return { text: texts.join("\n\n"), images, documents };
}

export function cutOffToolCall(message: Pick<ChatMessage, "finish" | "parts">): string | null {
  const last = message.parts.at(-1);
  return message.finish === "stopped" && last?.type === "tool" && last.status === "error" ? last.callId : null;
}

export function answerText(parts: readonly ChatMessagePart[]): string {
  return parts
    .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : []))
    .join("\n\n");
}

export function streamStage(parts: readonly ChatMessagePart[]): StreamStage {
  const last = parts[parts.length - 1];
  if (!last) return "thinking";
  if (last.type === "reasoning") return "reasoning";
  if (last.type === "tool" && last.status === "running") return "tool";
  if (last.type === "text") return "writing";
  return "thinking";
}

export function galleryColumns(count: number): 1 | 2 | 3 {
  if (count <= 1) return 1;
  if (count === 2 || count === 4) return 2;
  return 3;
}

export function fitBox(
  width: number | null,
  height: number | null,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  if (!width || !height || width <= 0 || height <= 0) {
    const side = Math.min(maxWidth, maxHeight);
    return { width: side, height: side };
  }
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export function durationParts(ms: number): DurationParts {
  const safe = Math.max(0, ms);
  if (safe < 1000) return { unit: "ms", value: Math.round(safe) };
  if (safe < 9950) return { unit: "s", value: Math.round(safe / 100) / 10 };
  const total = Math.round(safe / 1000);
  if (total < 60) return { unit: "s", value: total };
  return { unit: "min", minutes: Math.floor(total / 60), seconds: total % 60 };
}

export function middleTruncate(name: string, max: number): string {
  const chars = Array.from(name);
  if (chars.length <= max) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 8 ? Array.from(name.slice(dot)) : [];
  const base = ext.length ? Array.from(name.slice(0, dot)) : chars;
  const room = Math.max(2, max - ext.length - 1);
  const head = Math.ceil(room * 0.6);
  const tail = room - head;
  return `${base.slice(0, head).join("")}${ELLIPSIS}${tail > 0 ? base.slice(-tail).join("") : ""}${ext.join("")}`;
}

export function documentKind(mimeType: string, name: string): DocumentKind {
  const type = mimeType.toLowerCase();
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  if (type.includes("spreadsheetml") || type === "text/csv" || ext === "xlsx" || ext === "csv") return "sheet";
  if (type.includes("wordprocessingml") || ext === "docx") return "document";
  if (type === "application/json" || type === "text/html" || ["json", "html", "htm"].includes(ext)) return "code";
  if (type.startsWith("text/") || ["txt", "md", "markdown"].includes(ext)) return "text";
  return "generic";
}

export function prettyJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  const parsed = parseJsonOrNull(trimmed);
  if (parsed === null || typeof parsed !== "object") return null;
  return JSON.stringify(parsed, null, 2);
}

export function argumentPreview(text: string, max = 120): string {
  const parsed = parseJsonOrNull(text.trim());
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    for (const key of PREVIEW_KEYS) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return clip(value, max);
    }
    if (!Object.keys(record).length) return "";
  }
  return clip(text, max);
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(line);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}${ELLIPSIS}` : line;
}

export function looksCut(text: string | null): boolean {
  if (!text?.endsWith(ELLIPSIS)) return false;
  return new TextEncoder().encode(text).length >= CHAT_DISPLAY_BYTES - CUT_SLACK_BYTES;
}

export function pickSuggestions(features: SuggestionFeatures): SuggestionId[] {
  const picked: SuggestionId[] = [];
  if (features.tools > 0) picked.push("tools");
  if (features.knowledge > 0) picked.push("knowledge");
  if (features.images) picked.push("image");
  if (features.documents) picked.push("document");
  for (const id of GENERIC_SUGGESTIONS) {
    if (picked.length >= MAX_SUGGESTIONS) break;
    picked.push(id);
  }
  return picked.slice(0, MAX_SUGGESTIONS);
}

export function dayPart(hour: number): DayPart {
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "night";
}

export function hourOf(formatted: string): number {
  const hour = Number.parseInt(formatted.replace(/^\D+/, ""), 10);
  return Number.isFinite(hour) ? hour % 24 : 12;
}

export function firstName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes("@")) return "";
  return trimmed.split(/\s+/)[0] ?? "";
}

export function editorRows(text: string): number {
  return Math.min(12, Math.max(3, text.split("\n").length + 1));
}

export function isLongText(text: string): boolean {
  return text.length > LONG_TEXT_CHARS || text.split("\n").length > LONG_TEXT_LINES;
}
