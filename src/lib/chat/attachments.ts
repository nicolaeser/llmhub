import "server-only";
import { createHash } from "node:crypto";
import type { SharpOptions } from "sharp";
import db, { type Queryable } from "@/lib/db/prisma";
import type { Row } from "@/lib/db/types";
import { deleteObject, getObject, putObject } from "@/lib/gateway/storage/objects";
import { ApiProblem } from "@/lib/http/problem";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { decodeText, extensionOf, extractDocument } from "@/lib/rag/extract";
import { isZip, zipEntries } from "@/lib/rag/zip";
import { requireChat } from "@/lib/chat/access";
import { imageOf } from "@/lib/chat/imaging";
import { cutText } from "@/lib/chat/text";
import {
  CHAT_ATTACHMENT_CACHE,
  CHAT_ATTACHMENT_REVALIDATE,
  CHAT_IMAGE_TYPES,
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_ATTACHMENT_NAME,
  CHAT_MAX_DOCUMENT_TEXT,
  CHAT_MAX_ID,
  CHAT_MAX_IMAGE_PIXELS,
  CHAT_MAX_OFFICE_UNPACKED_BYTES,
  CHAT_MAX_UNBOUND_UPLOADS,
  CHAT_OBJECT_KIND,
  CHAT_ORPHAN_GRACE_MS,
  CHAT_PURGE_BATCH,
  CHAT_THUMB_PX,
  CHAT_UNBOUND_TTL_MS,
} from "@/lib/chat/constants";
import { chatAttachmentVariantSchema } from "@/schemas/chat";
import type { ChatAttachment, ChatAttachmentKind } from "@/types/chat";

type AttachmentRow = Row<"ChatAttachment">;
type ViewRow = Pick<AttachmentRow, "id" | "name" | "mimeType" | "size" | "kind" | "width" | "height">;
type TextState = "" | "ready" | "none" | "failed";

export type DetectedAttachment = { mimeType: string; kind: ChatAttachmentKind };

type ImageFacts = { width: number; height: number; thumb: Uint8Array; mimeType: string | null };

const PNG = "image/png";
const JPEG = "image/jpeg";
const GIF = "image/gif";
const WEBP = "image/webp";
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const TEXT_TYPES: Readonly<Record<string, string>> = {
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
};

const OFFICE_TYPES: Readonly<Record<string, { mimeType: string; entry: string }>> = {
  docx: { mimeType: DOCX, entry: "word/document.xml" },
  xlsx: { mimeType: XLSX, entry: "xl/workbook.xml" },
};

const EXTENSIONS: Readonly<Record<string, string>> = {
  [PNG]: "png",
  [JPEG]: "jpg",
  [GIF]: "gif",
  [WEBP]: "webp",
  [PDF]: "pdf",
  [DOCX]: "docx",
  [XLSX]: "xlsx",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
  "text/html": "html",
};

const SHARP_FORMATS: Readonly<Record<string, string>> = { png: PNG, jpeg: JPEG, gif: GIF, webp: WEBP };

const SHARP_INPUT: SharpOptions = { limitInputPixels: CHAT_MAX_IMAGE_PIXELS, failOn: "error", pages: 1 };

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  return bytes.byteLength >= offset + signature.length && signature.every((value, index) => bytes[offset + index] === value);
}

function ascii(bytes: Uint8Array, value: string, offset = 0): boolean {
  return startsWith(
    bytes,
    [...value].map((char) => char.charCodeAt(0)),
    offset,
  );
}

function sniffBinary(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return PNG;
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return JPEG;
  if (ascii(bytes, "GIF87a") || ascii(bytes, "GIF89a")) return GIF;
  if (ascii(bytes, "RIFF") && ascii(bytes, "WEBP", 8)) return WEBP;
  if (ascii(bytes, "%PDF-")) return PDF;
  return null;
}

export function detectAttachmentType(filename: string, bytes: Uint8Array): DetectedAttachment | null {
  if (!bytes.byteLength) return null;
  const sniffed = sniffBinary(bytes);
  if (sniffed) return { mimeType: sniffed, kind: sniffed === PDF ? "document" : "image" };
  const extension = extensionOf(filename);
  if (isZip(bytes)) {
    const office = OFFICE_TYPES[extension];
    if (!office) return null;
    const names = new Set(zipEntries(bytes).map((entry) => entry.name));
    return names.has(office.entry) ? { mimeType: office.mimeType, kind: "document" } : null;
  }
  const textType = extension ? TEXT_TYPES[extension] : "text/plain";
  if (!textType || decodeText(bytes) === null) return null;
  return { mimeType: textType, kind: "document" };
}

export function declaredUnpackedBytes(bytes: Uint8Array): number {
  return zipEntries(bytes).reduce((sum, entry) => sum + entry.uncompressedSize, 0);
}

export function sanitizeAttachmentName(raw: string, mimeType: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[\t\n\v\f\r\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const fallback = `file.${EXTENSIONS[mimeType] ?? "bin"}`;
  if (!cleaned) return fallback;
  if (cleaned.length <= CHAT_MAX_ATTACHMENT_NAME) return cleaned;
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 ? cleaned.slice(dot) : "";
  if (extension.length > 0 && extension.length <= 16) {
    return `${cutText(cleaned.slice(0, dot), CHAT_MAX_ATTACHMENT_NAME - extension.length).trimEnd()}${extension}`;
  }
  return cutText(cleaned, CHAT_MAX_ATTACHMENT_NAME).trimEnd();
}

function invalidFile(detail: string): ApiProblem {
  return new ApiProblem("VALIDATION", detail, { errors: [{ pointer: "#/file", detail }] });
}

function invalidIds(detail: string): ApiProblem {
  return new ApiProblem("VALIDATION", detail, { errors: [{ pointer: "#/attachmentIds", detail }] });
}

async function imageFacts(payload: Uint8Array): Promise<ImageFacts | null> {
  try {
    const metadata = await (await imageOf(payload, SHARP_INPUT)).metadata();
    const thumb = await (
      await imageOf(payload, SHARP_INPUT)
    )
      .autoOrient()
      .resize({ width: CHAT_THUMB_PX, height: CHAT_THUMB_PX, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    return {
      width: metadata.autoOrient?.width ?? metadata.width,
      height: metadata.autoOrient?.height ?? metadata.height,
      thumb: new Uint8Array(thumb),
      mimeType: SHARP_FORMATS[metadata.format] ?? null,
    };
  } catch (err) {
    logger.info("chat.image_refused", errorFields(err));
    return null;
  }
}

async function asPng(payload: Uint8Array): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await (await imageOf(payload, SHARP_INPUT)).autoOrient().png().toBuffer());
  } catch (err) {
    logger.info("chat.image_refused", errorFields(err));
    return null;
  }
}

function documentFacts(name: string, mimeType: string, payload: Uint8Array): { text: string | null; textState: TextState } {
  if ((mimeType === DOCX || mimeType === XLSX) && declaredUnpackedBytes(payload) > CHAT_MAX_OFFICE_UNPACKED_BYTES) {
    throw invalidFile(`the document unpacks to more than ${CHAT_MAX_OFFICE_UNPACKED_BYTES / (1024 * 1024)} MB`);
  }
  const extraction = extractDocument({ filename: name, contentType: mimeType, payload });
  if (extraction.kind === "text") return { text: cutText(extraction.text, CHAT_MAX_DOCUMENT_TEXT), textState: "ready" };
  if (mimeType === PDF) return { text: null, textState: extraction.kind === "ocr" ? "" : "none" };
  throw invalidFile("the document has no readable text");
}

export function attachmentView(row: ViewRow): ChatAttachment {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mimeType,
    size: row.size,
    kind: row.kind === "image" ? "image" : "document",
    width: row.width,
    height: row.height,
  };
}

export async function removeChatObject(objectId: string, owner: string): Promise<boolean> {
  try {
    return await deleteObject(objectId, owner);
  } catch (err) {
    logger.warn("chat.attachment_delete_failed", { objectId, ...errorFields(err) });
    return false;
  }
}

async function trimUnbound(userId: string): Promise<void> {
  const rows = await db.orm.public.ChatAttachment.where({ userId })
    .where((row) => row.messageId.isNull())
    .select("objectId")
    .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
    .limit(CHAT_MAX_UNBOUND_UPLOADS + CHAT_PURGE_BATCH)
    .all();
  for (const row of rows.slice(CHAT_MAX_UNBOUND_UPLOADS)) await removeChatObject(row.objectId, userId);
}

function fileOf(form: FormData): File | null {
  const value = form.get("file");
  return value instanceof File ? value : null;
}

export async function uploadAttachment(form: FormData): Promise<ChatAttachment> {
  const session = await requireChat();
  const userId = session.user.id;
  const file = fileOf(form);
  if (!file || !file.size) throw invalidFile("a file is required");
  if (file.size > CHAT_MAX_ATTACHMENT_BYTES) throw new ApiProblem("PAYLOAD_TOO_LARGE", "the file is larger than the attachment limit");
  const payload = new Uint8Array(await file.arrayBuffer());
  if (payload.byteLength > CHAT_MAX_ATTACHMENT_BYTES) throw new ApiProblem("PAYLOAD_TOO_LARGE", "the file is larger than the attachment limit");
  const detected = detectAttachmentType(file.name, payload);
  if (!detected) throw invalidFile("this file type is not supported");
  const name = sanitizeAttachmentName(file.name, detected.mimeType);
  let facts: { width: number | null; height: number | null; thumb: Uint8Array | null; text: string | null; textState: TextState };
  if (detected.kind === "image") {
    const image = await imageFacts(payload);
    if (!image || image.mimeType !== detected.mimeType) throw invalidFile("the image could not be read");
    facts = { width: image.width, height: image.height, thumb: image.thumb, text: null, textState: "" };
  } else {
    facts = { width: null, height: null, thumb: null, ...documentFacts(name, detected.mimeType, payload) };
  }
  const stored = await putObject({
    kind: CHAT_OBJECT_KIND,
    owner: userId,
    filename: name,
    purpose: "upload",
    contentType: detected.mimeType,
    payload,
  });
  let row: AttachmentRow;
  try {
    row = await db.orm.public.ChatAttachment.create({
      userId,
      objectId: stored.id,
      name,
      mimeType: detected.mimeType,
      size: payload.byteLength,
      kind: detected.kind,
      origin: "upload",
      ...facts,
    });
  } catch (err) {
    await removeChatObject(stored.id, userId);
    throw err;
  }
  await trimUnbound(userId);
  return attachmentView(row);
}

function asciiName(name: string): string {
  return name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
}

function encodedName(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export type AttachmentContentOptions = { revalidate?: boolean; ifNoneMatch?: string | null };

export function attachmentEtag(id: string, variant?: "thumb"): string {
  const digest = createHash("sha256")
    .update(`${id}\n${variant ?? "original"}`)
    .digest("base64url");
  return `"${digest.slice(0, 32)}"`;
}

export function etagMatches(header: string | null | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((raw) => {
    const tag = raw.trim();
    return tag === "*" || tag.replace(/^W\//, "") === etag;
  });
}

function cacheHeaders(etag: string | null): Record<string, string> {
  return etag ? { "Cache-Control": CHAT_ATTACHMENT_REVALIDATE, ETag: etag } : { "Cache-Control": CHAT_ATTACHMENT_CACHE };
}

export function attachmentContentHeaders(input: {
  name: string;
  mimeType: string;
  inline: boolean;
  size: number;
  etag?: string | null;
}): Record<string, string> {
  return {
    "Content-Type": input.mimeType,
    "Content-Length": String(input.size),
    "Content-Disposition": `${input.inline ? "inline" : "attachment"}; filename="${asciiName(input.name)}"; filename*=UTF-8''${encodedName(input.name)}`,
    ...cacheHeaders(input.etag ?? null),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  };
}

function thumbName(name: string): string {
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.webp`;
}

function notModified(etag: string): Response {
  return new Response(null, { status: 304, headers: { ...cacheHeaders(etag), "X-Content-Type-Options": "nosniff" } });
}

export async function attachmentContent(id: string, variant?: "thumb", options: AttachmentContentOptions = {}): Promise<Response> {
  const session = await requireChat();
  const parsed = chatAttachmentVariantSchema.safeParse(variant === undefined ? {} : { variant });
  if (!parsed.success) {
    throw new ApiProblem("VALIDATION", "unknown variant", { errors: [{ parameter: "variant", detail: "unknown variant" }] });
  }
  if (typeof id !== "string" || !id || id.length > CHAT_MAX_ID) throw new Error("NOT_FOUND");
  const row = await db.orm.public.ChatAttachment.where({ id, userId: session.user.id })
    .select("id", "objectId", "name", "mimeType", "kind")
    .first();
  if (!row) throw new Error("NOT_FOUND");
  const etag = options.revalidate ? attachmentEtag(row.id, parsed.data.variant) : null;
  if (parsed.data.variant === "thumb") {
    if (row.kind !== "image") throw new Error("NOT_FOUND");
    const preview = await db.orm.public.ChatAttachment.where({ id: row.id, userId: session.user.id }).select("thumb").first();
    if (!preview?.thumb) throw new Error("NOT_FOUND");
    if (etag && etagMatches(options.ifNoneMatch, etag)) return notModified(etag);
    const thumb = new Uint8Array(preview.thumb);
    return new Response(thumb, {
      status: 200,
      headers: attachmentContentHeaders({ name: thumbName(row.name), mimeType: WEBP, inline: true, size: thumb.byteLength, etag }),
    });
  }
  if (etag && etagMatches(options.ifNoneMatch, etag)) return notModified(etag);
  const payload = await attachmentBytes(row);
  if (!payload) throw new Error("NOT_FOUND");
  const body = new Uint8Array(payload);
  return new Response(body, {
    status: 200,
    headers: attachmentContentHeaders({ name: row.name, mimeType: row.mimeType, inline: row.kind === "image", size: body.byteLength, etag }),
  });
}

export async function claimAttachments(userId: string, ids: readonly string[], q: Queryable = db): Promise<AttachmentRow[]> {
  if (!ids.length) return [];
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) throw invalidIds("an attachment is listed twice");
  const rows = await q.orm.public.ChatAttachment.where({ userId })
    .where((row) => row.id.in(unique))
    .where((row) => row.messageId.isNull())
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const claimed = unique.map((id) => byId.get(id)).filter((row): row is AttachmentRow => row !== undefined);
  if (claimed.length !== unique.length) throw invalidIds("an attachment does not exist or is already used");
  return claimed;
}

export async function bindAttachments(
  q: Queryable,
  ids: readonly string[],
  target: { conversationId: string; messageId: string },
): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const bound = await q.orm.public.ChatAttachment.where((row, { fns }) => fns.and(row.id.in(unique), row.messageId.isNull())).updateAndCount({
    conversationId: target.conversationId,
    messageId: target.messageId,
  });
  if (bound !== unique.length) throw invalidIds("an attachment does not exist or is already used");
}

export async function storeGeneratedImage(input: {
  userId: string;
  conversationId: string;
  messageId: string;
  name: string;
  mimeType: string;
  payload: Uint8Array;
}): Promise<ChatAttachment> {
  let payload = input.payload;
  let image = await imageFacts(payload);
  if (!image) throw invalidFile("the generated image could not be read");
  if (!image.mimeType || !(CHAT_IMAGE_TYPES as readonly string[]).includes(image.mimeType)) {
    const converted = await asPng(payload);
    if (!converted) throw invalidFile("the generated image could not be read");
    payload = converted;
    image = { ...image, mimeType: PNG };
  }
  const mimeType = image.mimeType ?? PNG;
  const name = sanitizeAttachmentName(input.name, mimeType);
  const stored = await putObject({
    kind: CHAT_OBJECT_KIND,
    owner: input.userId,
    filename: name,
    purpose: "generated",
    contentType: mimeType,
    payload,
  });
  try {
    const row = await db.orm.public.ChatAttachment.create({
      userId: input.userId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      objectId: stored.id,
      name,
      mimeType,
      size: payload.byteLength,
      kind: "image",
      origin: "generated",
      width: image.width,
      height: image.height,
      thumb: image.thumb,
    });
    return attachmentView(row);
  } catch (err) {
    await removeChatObject(stored.id, input.userId);
    throw err;
  }
}

export async function attachmentBytes(row: Pick<AttachmentRow, "objectId">): Promise<Uint8Array | null> {
  const stored = await getObject(row.objectId);
  if (!stored || !stored.payload.byteLength) return null;
  return stored.payload;
}

export async function saveAttachmentText(id: string, text: string | null, state: "ready" | "none" | "failed"): Promise<void> {
  await db.orm.public.ChatAttachment.where({ id }).updateAndCount({
    text: text === null ? null : cutText(text, CHAT_MAX_DOCUMENT_TEXT),
    textState: state,
  });
}

export async function purgeChatAttachments(now: Date = new Date()): Promise<number> {
  const unboundBefore = new Date(now.getTime() - CHAT_UNBOUND_TTL_MS);
  const orphanBefore = new Date(now.getTime() - CHAT_ORPHAN_GRACE_MS);
  const stale = await db.orm.public.ChatAttachment.where((row, { fns }) => fns.and(row.messageId.isNull(), row.createdAt.lt(unboundBefore)))
    .select("objectId")
    .orderBy((row) => row.createdAt.asc())
    .limit(CHAT_PURGE_BATCH)
    .all();
  const orphans = await db.orm.public.StoredObject.where({ kind: CHAT_OBJECT_KIND })
    .where((object) => object.createdAt.lt(orphanBefore))
    .where((object) => object.chatAttachments.none())
    .select("id")
    .orderBy((object) => object.createdAt.asc())
    .limit(CHAT_PURGE_BATCH)
    .all();
  const objectIds = new Set([...stale.map((row) => row.objectId), ...orphans.map((row) => row.id)]);
  let purged = 0;
  for (const objectId of objectIds) if (await removeChatObject(objectId, "")) purged += 1;
  return purged;
}
