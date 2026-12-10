import { CHAT_DISPLAY_BYTES, CHAT_FINISH_REASONS, CHAT_MAX_PREVIEW } from "@/lib/chat/constants";
import { chatError } from "@/lib/chat/error-codes";
import type { Row } from "@/lib/db/types";
import { cutText } from "@/lib/chat/text";
import type {
  ChatAttachment,
  ChatFinish,
  ChatMessage,
  ChatMessageError,
  ChatMessagePart,
  ChatToolStatus,
  ChatUsage,
} from "@/types/chat";

const ELLIPSIS = "…";
const TOOL_STATUSES: readonly ChatToolStatus[] = ["running", "ok", "error", "denied"];

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function attachmentOf(value: unknown): ChatAttachment | null {
  const rec = recordOf(value);
  if (!rec || typeof rec.id !== "string") return null;
  return {
    id: rec.id,
    name: text(rec.name),
    mimeType: text(rec.mimeType),
    size: numberOrNull(rec.size) ?? 0,
    kind: rec.kind === "image" ? "image" : "document",
    width: numberOrNull(rec.width),
    height: numberOrNull(rec.height),
  };
}

function partOf(value: unknown): ChatMessagePart | null {
  const rec = recordOf(value);
  if (!rec) return null;
  switch (rec.type) {
    case "text":
      return { type: "text", text: text(rec.text) };
    case "reasoning":
      return { type: "reasoning", text: text(rec.text), durationMs: numberOrNull(rec.durationMs) };
    case "tool":
      return {
        type: "tool",
        callId: text(rec.callId),
        server: text(rec.server),
        serverName: text(rec.serverName),
        tool: text(rec.tool),
        title: text(rec.title),
        arguments: text(rec.arguments),
        status: TOOL_STATUSES.find((status) => status === rec.status) ?? "error",
        output: textOrNull(rec.output),
        durationMs: numberOrNull(rec.durationMs),
      };
    case "image": {
      const attachment = attachmentOf(rec.attachment);
      return attachment ? { type: "image", attachment, prompt: textOrNull(rec.prompt) } : null;
    }
    case "file": {
      const attachment = attachmentOf(rec.attachment);
      return attachment ? { type: "file", attachment } : null;
    }
    case "citation":
      return {
        type: "citation",
        index: numberOrNull(rec.index) ?? 0,
        title: text(rec.title),
        source: text(rec.source),
        url: textOrNull(rec.url),
        snippet: textOrNull(rec.snippet),
      };
    default:
      return null;
  }
}

export function storedParts(raw: unknown): ChatMessagePart[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(partOf).filter((part): part is ChatMessagePart => part !== null);
}

function usageOf(raw: unknown): ChatUsage | null {
  const rec = recordOf(raw);
  if (!rec || !Object.keys(rec).length) return null;
  return {
    prompt: numberOrNull(rec.prompt) ?? 0,
    completion: numberOrNull(rec.completion) ?? 0,
    total: numberOrNull(rec.total) ?? 0,
    cached: numberOrNull(rec.cached),
    reasoning: numberOrNull(rec.reasoning),
    costUsd: numberOrNull(rec.costUsd),
    durationMs: numberOrNull(rec.durationMs),
  };
}

function finishOf(raw: string): ChatFinish | null {
  return CHAT_FINISH_REASONS.find((reason) => reason === raw) ?? null;
}

function errorOf(raw: unknown): ChatMessageError | null {
  const rec = recordOf(raw);
  if (!rec || !Object.keys(rec).length) return null;
  return chatError(text(rec.code));
}

export function messageView(row: Row<"ChatMessage">): ChatMessage {
  return {
    id: row.id,
    role: row.role === "assistant" ? "assistant" : "user",
    createdAt: row.createdAt.toISOString(),
    model: row.model || null,
    parts: storedParts(row.parts),
    usage: usageOf(row.usage),
    finish: finishOf(row.finish),
    error: errorOf(row.error),
  };
}

const CHAT_PREVIEW_SOURCE = 2_000;

export function plainPreview(text: string): string {
  return text
    .replace(/!?\[([^\]\n]{0,200})\]\([^)\n]{0,500}\)/g, "$1")
    .replace(/\*\*|__|~~|`+/g, "")
    .replace(/\*(\S[^*\n]{0,200}?)\*/g, "$1")
    .replace(/(^|\n)\s{0,8}(?:#{1,6}|>|[-*+]|\d{1,3}[.)])\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function previewOf(parts: readonly ChatMessagePart[]): string {
  const first = parts.find((part) => part.type === "text" && part.text.trim().length > 0);
  if (!first || first.type !== "text") return "";
  const line = plainPreview(cutText(first.text, CHAT_PREVIEW_SOURCE));
  if (line.length <= CHAT_MAX_PREVIEW) return line;
  return `${cutText(line, CHAT_MAX_PREVIEW - ELLIPSIS.length).trimEnd()}${ELLIPSIS}`;
}

export function displayText(value: string): string {
  if (Buffer.byteLength(value, "utf8") <= CHAT_DISPLAY_BYTES) return value;
  const budget = CHAT_DISPLAY_BYTES - Buffer.byteLength(ELLIPSIS, "utf8");
  let used = 0;
  let end = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > budget) break;
    used += size;
    end += char.length;
  }
  return `${value.slice(0, end)}${ELLIPSIS}`;
}
