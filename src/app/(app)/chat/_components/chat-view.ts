import type {
  ChatAttachment,
  ChatConversation,
  ChatConversationPage,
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

export function shownConversations(
  rows: readonly ChatConversationSummary[],
  openId: string | null,
  running: ReadonlySet<string>,
): ChatConversationSummary[] {
  return rows.filter((row) => row.messageCount > 0 || row.title !== "" || row.id === openId || running.has(row.id));
}

export function mergeConversationPage(
  rows: readonly ChatConversationSummary[],
  page: readonly ChatConversationSummary[],
): ChatConversationSummary[] {
  const known = new Set(rows.map((row) => row.id));
  return [...rows, ...page.filter((row) => !known.has(row.id))];
}

export function refreshConversationPage(
  current: ChatConversationPage,
  fresh: ChatConversationPage,
  keep: ReadonlySet<string>,
): ChatConversationPage {
  const listed = new Set(fresh.rows.map((row) => row.id));
  const last = fresh.rows[fresh.rows.length - 1];
  const beyond = (row: ChatConversationSummary) => Boolean(fresh.nextCursor && last && compareConversations(row, last) > 0);
  const kept = current.rows.filter((row) => !listed.has(row.id) && (keep.has(row.id) || beyond(row)));
  const rows = [...fresh.rows.map(summaryOf), ...kept].sort(compareConversations);
  const paged = current.rows.length > fresh.rows.length && fresh.nextCursor !== null;
  return { rows, nextCursor: paged ? current.nextCursor : fresh.nextCursor };
}

function sameMessage(a: ChatMessage, b: ChatMessage): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

export function reuseMessages(current: readonly ChatMessage[] | undefined, next: ChatMessage[]): ChatMessage[] {
  if (!current?.length) return next;
  const known = new Map(current.map((message) => [message.id, message]));
  let unchanged = current.length === next.length;
  const merged = next.map((message, index) => {
    const before = known.get(message.id);
    const kept = before && sameMessage(before, message) ? before : message;
    if (kept !== current[index]) unchanged = false;
    return kept;
  });
  return unchanged ? (current as ChatMessage[]) : merged;
}

export function withConversation(
  current: ChatConversation | undefined,
  next: ChatConversation,
): ChatConversation {
  return {
    ...next,
    messages: next.messages ? reuseMessages(current?.messages, next.messages) : (current?.messages ?? []),
  };
}

const TITLED_FINISHES: readonly ChatMessage["finish"][] = ["stop", "length", "tool_limit"];

export function titlePending(conversation: ChatConversation): boolean {
  if (conversation.title || conversation.running) return false;
  return (conversation.messages ?? []).some((message) => message.role === "assistant" && TITLED_FINISHES.includes(message.finish));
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

export function activeToolCount(settings: ChatSettingsResolved, setup: ChatSetup, model: string | null = null): number {
  if (setup.models.find((entry) => entry.id === model)?.tools === false) return 0;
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

export function openAnswerId(messages: readonly ChatMessage[]): string | null {
  const last = messages[messages.length - 1];
  return last && last.role === "assistant" && last.finish === null ? last.id : null;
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

export type SentMessage = { text: string; attachmentIds: readonly string[]; retryOf?: string; editOf?: string };

function carries(message: ChatMessage, sent: SentMessage): boolean {
  if (message.role !== "user" || messageText(message) !== sent.text) return false;
  const held = new Set(userAttachments(message).map((attachment) => attachment.id));
  return sent.attachmentIds.every((id) => held.has(id));
}

export function sendLanded(
  stored: readonly ChatMessage[],
  loaded: readonly ChatMessage[],
  sent: SentMessage,
): boolean {
  const known = new Set(stored.map((message) => message.id));
  if (sent.retryOf) return known.has(sent.retryOf) && !loaded.some((message) => message.id === sent.retryOf);
  if (sent.editOf) {
    const at = loaded.findIndex((message) => message.id === sent.editOf);
    const answer = at === -1 ? undefined : loaded[at + 1];
    return at !== -1 && messageText(loaded[at]) === sent.text && Boolean(answer) && !known.has(answer!.id);
  }
  return loaded.some((message) => !known.has(message.id) && carries(message, sent));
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

export type UploadStatus = "uploading" | "ready" | "failed";

export type PendingUpload = {
  key: string;
  attachment: ChatAttachment;
  status: UploadStatus;
  progress: number;
  preview: string | null;
};

export type ChatDraft = { text: string; uploads: PendingUpload[] };

export const EMPTY_DRAFT: ChatDraft = { text: "", uploads: [] };

export function draftEmpty(draft: ChatDraft | undefined): boolean {
  return !draft || (!draft.text && !draft.uploads.length);
}

export function mergeDrafts(returned: ChatDraft, current: ChatDraft | undefined): ChatDraft {
  if (draftEmpty(current)) return returned;
  const typed = current!;
  const held = new Set(returned.uploads.map((upload) => upload.key));
  return {
    text: returned.text && typed.text ? `${returned.text}\n${typed.text}` : returned.text || typed.text,
    uploads: [...returned.uploads, ...typed.uploads.filter((upload) => !held.has(upload.key))],
  };
}

export function withUpload(
  drafts: Record<string, ChatDraft>,
  uploadKey: string,
  patch: Partial<PendingUpload>,
): Record<string, ChatDraft> {
  const owner = Object.keys(drafts).find((key) => drafts[key].uploads.some((upload) => upload.key === uploadKey));
  if (owner === undefined) return drafts;
  const draft = drafts[owner];
  return {
    ...drafts,
    [owner]: { ...draft, uploads: draft.uploads.map((upload) => (upload.key === uploadKey ? { ...upload, ...patch } : upload)) },
  };
}

export const DRAFT_STASH_KEY = "llmhub.chat.drafts";

const DRAFT_STASH_TTL_MS = 3_600_000;

export function stashDrafts(owner: string, drafts: Record<string, ChatDraft>, now: number): string | null {
  const texts = Object.entries(drafts).flatMap(([key, draft]) => (draft.text.trim() ? [[key, draft.text] as const] : []));
  if (!owner || !texts.length) return null;
  return JSON.stringify({ owner, at: now, texts: Object.fromEntries(texts) });
}

export function stashedDrafts(raw: string | null, owner: string, now: number): Record<string, ChatDraft> {
  if (!raw || !owner) return {};
  let stash: unknown;
  try {
    stash = JSON.parse(raw);
  } catch {
    return {};
  }
  const record = stash && typeof stash === "object" ? (stash as Record<string, unknown>) : {};
  const fresh = typeof record.at === "number" && now >= record.at && now - record.at <= DRAFT_STASH_TTL_MS;
  if (record.owner !== owner || !fresh || !record.texts || typeof record.texts !== "object") return {};
  const drafts: Record<string, ChatDraft> = {};
  for (const [key, text] of Object.entries(record.texts)) {
    if (typeof text === "string" && text) drafts[key] = { text, uploads: [] };
  }
  return drafts;
}

export const BUSY_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000];

export function busyRetryDelay(attempt: number): number | null {
  return BUSY_RETRY_DELAYS_MS[attempt] ?? null;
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

const STATUS_CODES: Readonly<Record<number, string>> = {
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  413: "PAYLOAD_TOO_LARGE",
  429: "RATE_LIMIT_EXCEEDED",
};

export function problemCode(body: unknown, status: number): string {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if (typeof record.code === "string" && record.code) return record.code;
  return STATUS_CODES[status] ?? "REQUEST_FAILED";
}

export const SEND_ERROR_CODES = [
  "CHAT_BUSY",
  "VISION_UNSUPPORTED",
  "BUDGET_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
  "CONCURRENCY_LIMIT_EXCEEDED",
  "GUARDRAIL_BLOCKED",
  "PII_BLOCKED",
  "UPSTREAM_ERROR",
  "UPSTREAM_BUSY",
  "NO_HEALTHY_DEPLOYMENT",
  "MODEL_UNAVAILABLE",
  "CONTEXT_LENGTH_EXCEEDED",
  "VALIDATION",
  "PAYLOAD_TOO_LARGE",
  "NOT_FOUND",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "INTERRUPTED",
  "CONTENT_FILTERED",
  "INCOMPLETE",
  "INTERNAL_ERROR",
  "OFFLINE",
  "REQUEST_FAILED",
] as const;

export type SendErrorCode = (typeof SEND_ERROR_CODES)[number] | "other";

const SEND_ERROR_ALIASES: Readonly<Record<string, SendErrorCode>> = {
  RATE_LIMITED: "RATE_LIMIT_EXCEEDED",
  UPSTREAM_TIMEOUT: "UPSTREAM_ERROR",
  UPSTREAM_OVERLOADED: "UPSTREAM_BUSY",
  UPSTREAM_RATE_LIMITED: "UPSTREAM_BUSY",
  PROVIDER_BUSY: "UPSTREAM_BUSY",
  OVERLOADED: "UPSTREAM_BUSY",
  NO_PROVIDER_KEY: "NO_HEALTHY_DEPLOYMENT",
  MODEL_ACCESS_DENIED: "MODEL_UNAVAILABLE",
  MODEL_NOT_FOUND: "MODEL_UNAVAILABLE",
  INVALID_PARAMETER: "VALIDATION",
  INVALID_JSON: "VALIDATION",
  INVALID_REQUEST: "VALIDATION",
  BAD_REQUEST: "VALIDATION",
  UNSUPPORTED_MEDIA_TYPE: "VALIDATION",
  SERVER_RESTARTING: "REQUEST_FAILED",
  CLIENT_CLOSED_REQUEST: "INTERRUPTED",
};

export function sendErrorCode(code: string | null | undefined): SendErrorCode {
  const key = (code ?? "").trim().toUpperCase();
  return SEND_ERROR_ALIASES[key] ?? SEND_ERROR_CODES.find((known) => known === key) ?? "other";
}

export type ChatErrorPhase = "send" | "answer";

export type ChatErrorText = { code: SendErrorCode; phase: ChatErrorPhase };

export function chatErrorText(code: string | null | undefined, phase: ChatErrorPhase): ChatErrorText {
  return { code: sendErrorCode(code), phase };
}

export type UploadFailure = "unreadable" | "size" | null;

export function uploadFailure(code: string): UploadFailure {
  const known = sendErrorCode(code);
  if (known === "VALIDATION") return "unreadable";
  if (known === "PAYLOAD_TOO_LARGE") return "size";
  return null;
}

const SIGNED_OUT_CODES: readonly SendErrorCode[] = ["UNAUTHORIZED"];
const ACCESS_CODES: readonly SendErrorCode[] = ["UNAUTHORIZED", "FORBIDDEN"];
const STALE_SETUP_CODES: readonly SendErrorCode[] = ["VALIDATION", "MODEL_UNAVAILABLE"];

export function signedOutError(code: string): boolean {
  return SIGNED_OUT_CODES.includes(sendErrorCode(code));
}

export function accessError(code: string): boolean {
  return ACCESS_CODES.includes(sendErrorCode(code));
}

export function staleSetupError(code: string): boolean {
  return STALE_SETUP_CODES.includes(sendErrorCode(code));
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
