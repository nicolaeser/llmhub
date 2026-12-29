import "server-only";
import type { SharpOptions } from "sharp";
import db from "@/lib/db/prisma";
import type { Row } from "@/lib/db/types";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { featureModel } from "@/lib/models/feature-models";
import { ocrDocument } from "@/lib/rag/models";
import { attachmentBytes, saveAttachmentText } from "@/lib/chat/attachments";
import { chatFailureCode, logChatFailure } from "@/lib/chat/errors";
import { imageOf } from "@/lib/chat/imaging";
import { CHAT_IMAGE_PNG_MAX_BYTES, CHAT_INLINE_BUDGET_BYTES, CHAT_MAX_IMAGE_PIXELS } from "@/lib/chat/constants";
import { storedParts } from "@/lib/chat/messages";
import { knownModelLimit } from "@/lib/chat/model-capabilities";
import {
  assistantMessages,
  buildMessages,
  CHAT_IMAGE_MAX_PX,
  recentImageIds,
  type HistoryTurn,
  type PreparedAttachment,
} from "@/lib/chat/history";
import type { ChatMessagePart, ChatModelTarget, ChatSettingsResolved } from "@/types/chat";
import type { JsonMap, Principal } from "@/types/gateway";

export const CHAT_OCR_ENDPOINT = "chat:ocr";
const PDF = "application/pdf";
const MODEL_IMAGE_INPUT: SharpOptions = { animated: false, limitInputPixels: CHAT_MAX_IMAGE_PIXELS, failOn: "error" };

export type ChatAttachmentSource = Pick<
  Row<"ChatAttachment">,
  "id" | "objectId" | "name" | "mimeType" | "size" | "kind" | "width" | "height" | "text" | "textState"
>;

export type ChatHistoryRow = Pick<Row<"ChatMessage">, "id" | "seq" | "role" | "parts" | "transcript">;

export type ChatUserInput = { text: string; attachments: readonly ChatAttachmentSource[] };

export type InlineBudget = { remaining: number };

function dataUrl(mimeType: string, bytes: Uint8Array): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
}

export async function modelImage(bytes: Uint8Array, mimeType: string): Promise<{ mimeType: string; bytes: Uint8Array }> {
  const meta = await (await imageOf(bytes, MODEL_IMAGE_INPUT)).metadata();
  const pipeline = async () =>
    (await imageOf(bytes, MODEL_IMAGE_INPUT))
      .rotate()
      .resize({ width: CHAT_IMAGE_MAX_PX, height: CHAT_IMAGE_MAX_PX, fit: "inside", withoutEnlargement: true });
  if (mimeType === "image/jpeg") return { mimeType, bytes: new Uint8Array(await (await pipeline()).jpeg({ quality: 88 }).toBuffer()) };
  if (mimeType === "image/webp") return { mimeType, bytes: new Uint8Array(await (await pipeline()).webp({ quality: 88 }).toBuffer()) };
  const png = new Uint8Array(await (await pipeline()).png().toBuffer());
  if (png.byteLength <= CHAT_IMAGE_PNG_MAX_BYTES || meta.hasAlpha) return { mimeType: "image/png", bytes: png };
  return { mimeType: "image/jpeg", bytes: new Uint8Array(await (await pipeline()).jpeg({ quality: 88 }).toBuffer()) };
}

export function expectedImageBytes(row: Pick<ChatAttachmentSource, "size" | "width" | "height">): number {
  const side = Math.max(row.width ?? 0, row.height ?? 0);
  if (side <= CHAT_IMAGE_MAX_PX) return row.size;
  const scale = CHAT_IMAGE_MAX_PX / side;
  return Math.ceil(row.size * scale * scale);
}

async function imageAttachment(row: ChatAttachmentSource, budget: InlineBudget): Promise<PreparedAttachment> {
  if (expectedImageBytes(row) > budget.remaining) return { kind: "image_note", name: row.name, reason: "budget" };
  const bytes = await attachmentBytes(row);
  if (!bytes) return { kind: "image_note", name: row.name, reason: "missing" };
  try {
    const image = await modelImage(bytes, row.mimeType);
    if (image.bytes.byteLength > budget.remaining) return { kind: "image_note", name: row.name, reason: "budget" };
    budget.remaining -= image.bytes.byteLength;
    return { kind: "image", name: row.name, dataUrl: dataUrl(image.mimeType, image.bytes) };
  } catch (err) {
    logger.warn("chat.image_prepare_failed", { attachmentId: row.id, ...errorFields(err) });
    return { kind: "image_note", name: row.name, reason: "missing" };
  }
}

type OcrContext = { principal: Principal; model: () => Promise<string> };

async function ocrPdf(row: ChatAttachmentSource, bytes: Uint8Array, ocr: OcrContext): Promise<string | null> {
  const model = await ocr.model();
  if (!model) return null;
  try {
    const text = await ocrDocument({
      principal: ocr.principal,
      endpoint: CHAT_OCR_ENDPOINT,
      model,
      document: { type: "document_url", document_url: dataUrl(PDF, bytes) },
    });
    await saveAttachmentText(row.id, text.trim() ? text : null, text.trim() ? "ready" : "none");
    return text.trim() ? text : null;
  } catch (err) {
    logChatFailure("chat.ocr_failed", chatFailureCode(err), err, { attachmentId: row.id });
    await saveAttachmentText(row.id, null, "failed");
    return null;
  }
}

function needsPdfBytes(row: Pick<ChatAttachmentSource, "kind" | "mimeType" | "text" | "textState">): boolean {
  return row.kind !== "image" && row.mimeType === PDF && !(row.textState === "ready" && row.text);
}

async function documentAttachment(
  row: ChatAttachmentSource,
  input: { native: boolean; pdfFiles: boolean; budget: InlineBudget; ocr: OcrContext },
): Promise<PreparedAttachment> {
  if (row.textState === "ready" && row.text) return { kind: "document", name: row.name, text: row.text };
  if (row.mimeType !== PDF) return { kind: "document_note", name: row.name, reason: "unreadable" };
  const wantsOcr = row.textState === "" && Boolean(await input.ocr.model());
  const native = input.native && input.pdfFiles;
  const absent = input.native ? "unsupported" : "older";
  const fits = native && row.size <= input.budget.remaining;
  if (!wantsOcr && !fits) return { kind: "document_note", name: row.name, reason: native ? "budget" : absent };
  const bytes = await attachmentBytes(row);
  if (!bytes) return { kind: "document_note", name: row.name, reason: "missing" };
  if (wantsOcr) {
    const text = await ocrPdf(row, bytes, input.ocr);
    if (text) return { kind: "document", name: row.name, text };
  }
  if (!native) return { kind: "document_note", name: row.name, reason: absent };
  if (bytes.byteLength > input.budget.remaining) return { kind: "document_note", name: row.name, reason: "budget" };
  input.budget.remaining -= bytes.byteLength;
  return { kind: "file", name: row.name, dataUrl: dataUrl(PDF, bytes) };
}

export async function prepareAttachments(
  rows: readonly ChatAttachmentSource[],
  input: { vision: boolean | null; recent: ReadonlySet<string>; ocr: OcrContext; budget: InlineBudget; nativePdf: boolean; pdfFiles?: boolean },
): Promise<PreparedAttachment[]> {
  const out: PreparedAttachment[] = [];
  for (const row of rows) {
    if (row.kind === "image") {
      if (input.vision === false) out.push({ kind: "image_note", name: row.name, reason: "vision" });
      else if (!input.recent.has(row.id)) out.push({ kind: "image_note", name: row.name, reason: "older" });
      else out.push(await imageAttachment(row, input.budget));
    } else
      out.push(
        await documentAttachment(row, { native: input.nativePdf, pdfFiles: input.pdfFiles !== false, budget: input.budget, ocr: input.ocr }),
      );
  }
  return out;
}

export function attachmentIdsOf(parts: readonly ChatMessagePart[]): string[] {
  return parts.flatMap((part) => (part.type === "image" || part.type === "file" ? [part.attachment.id] : []));
}

export function textOf(parts: readonly ChatMessagePart[]): string {
  return parts
    .filter((part) => part.type === "text")
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

async function historyAttachments(conversationId: string): Promise<Map<string, ChatAttachmentSource>> {
  const rows = await db.orm.public.ChatAttachment.where({ conversationId })
    .where((row) => row.messageId.isNotNull())
    .select("id", "objectId", "name", "mimeType", "size", "kind", "width", "height", "text", "textState")
    .all();
  return new Map(rows.map((row) => [row.id, row]));
}

function cachedFeatureModel(): () => Promise<string> {
  let pending: Promise<string> | null = null;
  return () => (pending ??= featureModel("knowledge", "ocr"));
}

type UserEntry = { role: "user"; text: string; rows: ChatAttachmentSource[] };

type TurnEntry = UserEntry | { role: "assistant"; messages: JsonMap[] };

function latestNativePdfTurn(entries: readonly TurnEntry[], before: number): number {
  for (let index = before - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.role === "user" && entry.rows.some(needsPdfBytes)) return index;
  }
  return -1;
}

export async function chatRequestBody(input: {
  conversationId: string;
  model: ChatModelTarget;
  settings: ChatSettingsResolved;
  history: readonly ChatHistoryRow[];
  user: ChatUserInput;
  principal: Principal;
  inlineBudget?: number;
}): Promise<JsonMap> {
  const stored = input.history.length ? await historyAttachments(input.conversationId) : new Map<string, ChatAttachmentSource>();
  const rowsOf = (parts: readonly ChatMessagePart[]) => attachmentIdsOf(parts).flatMap((id) => (stored.has(id) ? [stored.get(id)!] : []));
  const entries: TurnEntry[] = [];
  for (const row of input.history) {
    const parts = storedParts(row.parts);
    if (row.role === "user") entries.push({ role: "user", text: textOf(parts), rows: rowsOf(parts) });
    else {
      const messages = assistantMessages({ transcript: row.transcript, parts });
      if (messages.length) entries.push({ role: "assistant", messages });
    }
  }
  entries.push({ role: "user", text: input.user.text, rows: [...input.user.attachments] });
  const newest = entries.length - 1;
  const nativePdfTurn = latestNativePdfTurn(entries, newest);
  const imageIds = entries.flatMap((entry) =>
    entry.role === "user" ? entry.rows.filter((item) => item.kind === "image").map((item) => item.id) : [],
  );
  const context = {
    vision: input.model.vision,
    recent: recentImageIds(imageIds),
    ocr: { principal: input.principal, model: cachedFeatureModel() },
    budget: { remaining: input.inlineBudget ?? CHAT_INLINE_BUDGET_BYTES },
    pdfFiles: !knownModelLimit(input.model.id, "files"),
  };
  const prepared = new Map<number, PreparedAttachment[]>();
  for (let index = newest; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.role !== "user" || !entry.rows.length) continue;
    prepared.set(index, await prepareAttachments(entry.rows, { ...context, nativePdf: index === newest || index === nativePdfTurn }));
  }
  const turns: HistoryTurn[] = entries.map((entry, index) =>
    entry.role === "user" ? { role: "user", text: entry.text, attachments: prepared.get(index) ?? [] } : entry,
  );
  const body: JsonMap = {
    model: input.model.alias,
    messages: buildMessages({ system: input.settings.system, turns, contextTokens: input.model.contextTokens }),
    stream: true,
  };
  if (input.settings.reasoning !== "off" && input.model.reasoning !== false) body.reasoning_effort = input.settings.reasoning;
  return body;
}
