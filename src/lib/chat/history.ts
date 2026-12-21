import { asRecord } from "@/lib/gateway/core";
import { tokensForLength } from "@/lib/gateway/billing/tokens";
import type { ChatMessagePart } from "@/types/chat";
import type { JsonMap } from "@/types/gateway";

export const CHAT_IMAGE_MAX_PX = 2048;
export const CHAT_RECENT_IMAGES = 20;
export const IMAGE_TOKENS = 1_000;
export const FILE_TOKENS = 3_000;
export const MIN_ANSWER_RESERVE = 4_096;

export type ImageNoteReason = "vision" | "older" | "missing" | "budget";

export type DocumentNoteReason = "unreadable" | "missing" | "older" | "budget" | "unsupported";

export type PreparedAttachment =
  | { kind: "image"; name: string; dataUrl: string }
  | { kind: "image_note"; name: string; reason: ImageNoteReason }
  | { kind: "document"; name: string; text: string }
  | { kind: "file"; name: string; dataUrl: string }
  | { kind: "document_note"; name: string; reason: DocumentNoteReason };

export type UserTurn = { role: "user"; text: string; attachments: PreparedAttachment[] };

export type AssistantTurn = { role: "assistant"; messages: JsonMap[] };

export type HistoryTurn = UserTurn | AssistantTurn;

const IMAGE_NOTES: Record<ImageNoteReason, string> = {
  vision: "not shown, because this model cannot see images",
  older: "not shown again, because it is an older image of this conversation",
  missing: "no longer available",
  budget: "not shown, because the attachments of this request are too large to send together",
};

const DOCUMENT_NOTES: Record<DocumentNoteReason, string> = {
  unreadable: "its content could not be read",
  missing: "no longer available",
  older: "a PDF shared earlier in this conversation; it is not included again",
  budget: "not included, because the attachments of this request are too large to send together",
  unsupported: "not included, because this model cannot read PDF files; the user can paste the text or choose another model",
};

const UNNAMED_ATTACHMENT = "attachment";

function attributeValue(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/[\r\n]+/g, " ");
}

export function documentBlock(name: string, text: string): string {
  return `<document name="${attributeValue(name)}">\n${text}\n</document>`;
}

export function imageNote(name: string, reason: ImageNoteReason): string {
  return `[Image ${name}: ${IMAGE_NOTES[reason]}.]`;
}

export function documentNote(name: string, reason: DocumentNoteReason): string {
  return `[Document ${name}: ${DOCUMENT_NOTES[reason]}.]`;
}

function attachmentPart(attachment: PreparedAttachment): JsonMap {
  switch (attachment.kind) {
    case "image":
      return { type: "image_url", image_url: { url: attachment.dataUrl } };
    case "image_note":
      return { type: "text", text: imageNote(attachment.name, attachment.reason) };
    case "document":
      return { type: "text", text: documentBlock(attachment.name, attachment.text) };
    case "file":
      return { type: "file", file: { filename: attachment.name, file_data: attachment.dataUrl } };
    case "document_note":
      return { type: "text", text: documentNote(attachment.name, attachment.reason) };
  }
}

export function userMessage(turn: Pick<UserTurn, "text" | "attachments">): JsonMap {
  if (!turn.attachments.length) return { role: "user", content: turn.text };
  const content = turn.attachments.map(attachmentPart);
  if (turn.text) content.push({ type: "text", text: turn.text });
  return { role: "user", content };
}

export function assistantMessages(stored: { transcript: unknown; parts: readonly ChatMessagePart[] }): JsonMap[] {
  const transcript = Array.isArray(stored.transcript) ? stored.transcript.flatMap((raw) => (asRecord(raw) ? [asRecord(raw)!] : [])) : [];
  if (transcript.length) return transcript;
  const text = stored.parts
    .filter((part) => part.type === "text")
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  return text ? [{ role: "assistant", content: text }] : [];
}

export type NativeMediaCut = { body: JsonMap; files: number; images: number };

function withoutMediaPart(part: unknown, dropImages: boolean, cut: { files: number; images: number }): unknown {
  const record = asRecord(part);
  if (record?.type === "file") {
    cut.files += 1;
    const name = asRecord(record.file)?.filename;
    return { type: "text", text: documentNote(typeof name === "string" && name ? name : UNNAMED_ATTACHMENT, "unsupported") };
  }
  if (dropImages && record?.type === "image_url") {
    cut.images += 1;
    return { type: "text", text: imageNote(UNNAMED_ATTACHMENT, "vision") };
  }
  return part;
}

export function withoutNativeMedia(body: JsonMap, dropImages: boolean): NativeMediaCut {
  const cut = { files: 0, images: 0 };
  const messages = (Array.isArray(body.messages) ? body.messages : []).map((message: unknown) => {
    const record = asRecord(message);
    if (!record || !Array.isArray(record.content)) return message;
    return { ...record, content: record.content.map((part: unknown) => withoutMediaPart(part, dropImages, cut)) };
  });
  return cut.files + cut.images > 0 ? { body: { ...body, messages }, ...cut } : { body, ...cut };
}

export function recentImageIds(imageIds: readonly string[], limit = CHAT_RECENT_IMAGES): Set<string> {
  return new Set(imageIds.slice(Math.max(0, imageIds.length - limit)));
}

function isDataUrl(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("data:");
}

export function messageTokens(message: JsonMap): number {
  let media = 0;
  const text = JSON.stringify(message, (key, value: unknown) => {
    if (key === "image_url" && (isDataUrl(value) || isDataUrl(asRecord(value)?.url))) {
      media += IMAGE_TOKENS;
      return "";
    }
    if (key === "file_data" && isDataUrl(value)) {
      media += FILE_TOKENS;
      return "";
    }
    return value;
  });
  return tokensForLength(text.length) + media;
}

export function answerReserve(contextTokens: number): number {
  return Math.min(Math.max(MIN_ANSWER_RESERVE, Math.ceil(contextTokens * 0.2)), Math.floor(contextTokens / 2));
}

function exchanges(turns: readonly HistoryTurn[]): JsonMap[][] {
  const groups: JsonMap[][] = [];
  for (const turn of turns) {
    if (turn.role === "user") groups.push([userMessage(turn)]);
    else if (groups.length) groups[groups.length - 1]!.push(...turn.messages);
    else groups.push([...turn.messages]);
  }
  return groups;
}

export function buildMessages(input: {
  system: string;
  turns: readonly HistoryTurn[];
  contextTokens: number | null;
  overheadTokens?: number;
}): JsonMap[] {
  const system = input.system.trim() ? [{ role: "system", content: input.system }] : [];
  const groups = exchanges(input.turns);
  if (input.contextTokens && input.contextTokens > 0 && groups.length > 1) {
    const budget = input.contextTokens - answerReserve(input.contextTokens) - (input.overheadTokens ?? 0);
    const sizes = groups.map((group) => group.reduce((sum, message) => sum + messageTokens(message), 0));
    let total = sizes.reduce((sum, size) => sum + size, 0) + system.reduce((sum, message) => sum + messageTokens(message), 0);
    let first = 0;
    while (total > budget && first < groups.length - 1) {
      total -= sizes[first]!;
      first += 1;
    }
    return [...system, ...groups.slice(first).flat()];
  }
  return [...system, ...groups.flat()];
}
