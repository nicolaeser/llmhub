import type {
  ChatAttachment,
  ChatConversation,
  ChatConversationSummary,
  ChatLimits,
  ChatMessage,
  ChatSettingsResolved,
  ChatSetup,
} from "@/types/chat";

export const COARSE_POINTER = "(pointer: coarse)";

export const CONVERSATION_GROUPS = ["pinned", "today", "yesterday", "week", "older"] as const;

export type ConversationGroupId = (typeof CONVERSATION_GROUPS)[number];

export type ConversationGroup = { id: ConversationGroupId; rows: ChatConversationSummary[] };

const DAY_MS = 86_400_000;

const dayFormats = new Map<string, Intl.DateTimeFormat>();

function dayFormat(timeZone: string): Intl.DateTimeFormat {
  let format = dayFormats.get(timeZone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" });
    } catch {
      format = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "numeric", day: "numeric" });
    }
    dayFormats.set(timeZone, format);
  }
  return format;
}

export function zonedDayNumber(at: Date, timeZone: string): number {
  const parts = dayFormat(timeZone).formatToParts(at);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  return Math.round(Date.UTC(part("year"), part("month") - 1, part("day")) / DAY_MS);
}

export function groupOf(updatedAt: string, now: Date, timeZone: string): Exclude<ConversationGroupId, "pinned"> {
  const at = new Date(updatedAt);
  if (Number.isNaN(at.getTime())) return "older";
  const days = zonedDayNumber(now, timeZone) - zonedDayNumber(at, timeZone);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return "week";
  return "older";
}

export function groupConversations(
  rows: readonly ChatConversationSummary[],
  now: Date,
  timeZone: string,
): ConversationGroup[] {
  const buckets = new Map<ConversationGroupId, ChatConversationSummary[]>(CONVERSATION_GROUPS.map((id) => [id, []]));
  for (const row of rows) {
    const id = row.pinned ? "pinned" : groupOf(row.updatedAt, now, timeZone);
    buckets.get(id)!.push(row);
  }
  return CONVERSATION_GROUPS.map((id) => ({ id, rows: buckets.get(id)! })).filter((group) => group.rows.length > 0);
}

export function compareConversations(a: ChatConversationSummary, b: ChatConversationSummary): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export function shownUpdate(updatedAt: string, now: Date, settleMs: number): Date {
  const at = Date.parse(updatedAt);
  if (Number.isNaN(at) || now.getTime() - at < settleMs) return now;
  return new Date(at);
}

export function summaryOf(conversation: ChatConversationSummary): ChatConversationSummary {
  return {
    id: conversation.id,
    title: conversation.title,
    model: conversation.model,
    pinned: conversation.pinned,
    preview: conversation.preview,
    messageCount: conversation.messageCount,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  };
}

export function upsertConversation(
  rows: readonly ChatConversationSummary[],
  next: ChatConversationSummary,
): ChatConversationSummary[] {
  return [summaryOf(next), ...rows.filter((row) => row.id !== next.id)].sort(compareConversations);
}

export function patchConversation(
  rows: readonly ChatConversationSummary[],
  id: string,
  patch: Partial<ChatConversationSummary>,
): ChatConversationSummary[] {
  return rows.map((row) => (row.id === id ? { ...row, ...patch } : row)).sort(compareConversations);
}

export function mergeConversationPage(
  rows: readonly ChatConversationSummary[],
  page: readonly ChatConversationSummary[],
): ChatConversationSummary[] {
  const known = new Set(rows.map((row) => row.id));
  return [...rows, ...page.filter((row) => !known.has(row.id))];
}

export function withConversation(
  current: ChatConversation | undefined,
  next: ChatConversation,
): ChatConversation {
  return { ...next, messages: next.messages ?? current?.messages ?? [] };
}

export function defaultSettings(setup: ChatSetup): ChatSettingsResolved {
  return {
    system: "",
    serverIds: setup.servers.filter((server) => server.defaultEnabled && !server.needsSignIn).map((server) => server.id),
    knowledgeIds: [],
    imageGeneration: setup.imageGeneration.available,
    reasoning: "off",
  };
}

export function usableSettings(settings: ChatSettingsResolved, setup: ChatSetup): ChatSettingsResolved {
  const servers = new Set(setup.servers.filter((server) => !server.needsSignIn).map((server) => server.id));
  const knowledge = new Set(setup.knowledge.map((base) => base.id));
  return {
    ...settings,
    serverIds: settings.serverIds.filter((id) => servers.has(id)),
    knowledgeIds: settings.knowledgeIds.filter((id) => knowledge.has(id)),
    imageGeneration: settings.imageGeneration && setup.imageGeneration.available,
  };
}

export function activeToolCount(settings: ChatSettingsResolved, setup: ChatSetup): number {
  const usable = usableSettings(settings, setup);
  return usable.serverIds.length + usable.knowledgeIds.length + (usable.imageGeneration ? 1 : 0);
}

export function messagesBefore(messages: readonly ChatMessage[], id: string): ChatMessage[] {
  const index = messages.findIndex((message) => message.id === id);
  return index === -1 ? [...messages] : messages.slice(0, index);
}

export function userMessageBefore(messages: readonly ChatMessage[], assistantId: string): ChatMessage | null {
  const index = messages.findIndex((message) => message.id === assistantId);
  for (let at = index - 1; at >= 0; at -= 1) {
    if (messages[at].role === "user") return messages[at];
  }
  return null;
}

export function optimisticUser(
  id: string,
  text: string,
  attachments: readonly ChatAttachment[],
  createdAt: string,
): ChatMessage {
  return {
    id,
    role: "user",
    createdAt,
    model: null,
    parts: [
      ...attachments.map((attachment) => ({ type: "file" as const, attachment })),
      ...(text ? [{ type: "text" as const, text }] : []),
    ],
    usage: null,
    finish: null,
    error: null,
  };
}

export function userAttachments(message: ChatMessage): ChatAttachment[] {
  return message.parts.flatMap((part) => (part.type === "file" || part.type === "image" ? [part.attachment] : []));
}

const PREVIEW_CHARS = 160;

export function previewText(message: ChatMessage | null): string | null {
  const first = message?.parts.find((part) => part.type === "text" && part.text.trim().length > 0);
  if (!first || first.type !== "text") return null;
  const chars = [...first.text.replace(/\s+/g, " ").trim()];
  return chars.length <= PREVIEW_CHARS ? chars.join("") : `${chars.slice(0, PREVIEW_CHARS - 1).join("").trimEnd()}…`;
}

export function plainPreview(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|~~|`+/g, "")
    .replace(/\*(\S[^*]*?)\*/g, "$1")
    .replace(/(^|\s)(?:#{1,6}|>)\s+/g, "$1")
    .replace(/(^|:\s)[-*+]\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function messageText(message: ChatMessage): string {
  return message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

export type FileRejection = "type" | "size" | "count";

const EXTENSION_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  json: "application/json",
};

export function fileType(name: string, type: string): string {
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  return EXTENSION_TYPES[extension] ?? type.toLowerCase();
}

export function acceptAttribute(limits: ChatLimits): string {
  const extensions = Object.entries(EXTENSION_TYPES)
    .filter(([, type]) => limits.acceptedTypes.includes(type))
    .map(([extension]) => `.${extension}`);
  return [...limits.acceptedTypes, ...extensions].join(",");
}

export type FileCheck<T> = { accepted: T[]; rejected: { file: T; reason: FileRejection }[] };

export function checkFiles<T extends { name: string; type: string; size: number }>(
  files: readonly T[],
  limits: ChatLimits,
  held: number,
): FileCheck<T> {
  const accepted: T[] = [];
  const rejected: { file: T; reason: FileRejection }[] = [];
  for (const file of files) {
    if (!limits.acceptedTypes.includes(fileType(file.name, file.type))) rejected.push({ file, reason: "type" });
    else if (file.size > limits.maxAttachmentBytes || file.size === 0) rejected.push({ file, reason: "size" });
    else if (held + accepted.length >= limits.maxAttachments) rejected.push({ file, reason: "count" });
    else accepted.push(file);
  }
  return { accepted, rejected };
}

export function attachmentKind(type: string): ChatAttachment["kind"] {
  return type.startsWith("image/") ? "image" : "document";
}

export type ChatProblem = { code: string; detail: string };

export function problemOf(body: unknown, status: number): ChatProblem {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const code = typeof record.code === "string" && record.code ? record.code : status === 413 ? "PAYLOAD_TOO_LARGE" : "REQUEST_FAILED";
  const detail = typeof record.detail === "string" ? record.detail : "";
  return { code, detail };
}

export const SEND_ERROR_CODES = [
  "CHAT_BUSY",
  "VISION_UNSUPPORTED",
  "BUDGET_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
  "PAYLOAD_TOO_LARGE",
  "NOT_FOUND",
  "OFFLINE",
  "INTERRUPTED",
] as const;

export type SendErrorCode = (typeof SEND_ERROR_CODES)[number] | "other";

export function sendErrorCode(code: string): SendErrorCode {
  if (code === "CONCURRENCY_LIMIT_EXCEEDED" || code === "RATE_LIMITED") return "RATE_LIMIT_EXCEEDED";
  return SEND_ERROR_CODES.find((known) => known === code) ?? "other";
}

export function attachmentFromUpload(body: unknown): ChatAttachment | null {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const value = record && record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : record;
  if (!value || typeof value.id !== "string" || typeof value.name !== "string") return null;
  return value as unknown as ChatAttachment;
}

export function attachmentHref(id: string, variant?: "thumb"): string {
  const base = `/internal-api/chat/attachments/${encodeURIComponent(id)}/content`;
  return variant ? `${base}?variant=${variant}` : base;
}

export function messagesHref(conversationId: string): string {
  return `/internal-api/chat/conversations/${encodeURIComponent(conversationId)}/messages`;
}
