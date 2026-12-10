import "server-only";
import type { ZodError } from "zod";
import db, { type Queryable } from "@/lib/db/prisma";
import { containsPattern } from "@/lib/db/like";
import type { JsonObject, Row } from "@/lib/db/types";
import { ApiProblem, fieldErrors } from "@/lib/http/problem";
import { parseJsonOrNull } from "@/lib/utils/json";
import { requireChat } from "@/lib/chat/access";
import { removeChatObject } from "@/lib/chat/attachments";
import { CHAT_MAX_ID, CHAT_PAGE_SIZE } from "@/lib/chat/constants";
import { chatError } from "@/lib/chat/error-codes";
import { messageView } from "@/lib/chat/messages";
import { mergeSettings, storedSettings } from "@/lib/chat/settings";
import { chatModelIds, defaultChatSettings } from "@/lib/chat/setup";
import { chatCreateSchema, chatListSchema, chatPatchSchema } from "@/schemas/chat";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatConversation, ChatConversationPage, ChatConversationSummary } from "@/types/chat";

type ConversationRow = Row<"ChatConversation">;
type SummaryRow = Pick<
  ConversationRow,
  "id" | "title" | "model" | "pinned" | "preview" | "messageCount" | "createdAt" | "updatedAt"
>;

export type ConversationCursor = { pinned: boolean; updatedAt: Date; id: string };

export const INTERRUPTED_ERROR = chatError("INTERRUPTED");

const SUMMARY_COLUMNS = ["id", "title", "model", "pinned", "preview", "messageCount", "createdAt", "updatedAt"] as const;

function invalidBody(error: ZodError): ApiProblem {
  return new ApiProblem("VALIDATION", undefined, { errors: fieldErrors(error) });
}

function invalidField(field: string, detail: string): ApiProblem {
  return new ApiProblem("VALIDATION", detail, { errors: [{ pointer: `#/${field}`, detail }] });
}

export function encodeConversationCursor(row: Pick<ConversationRow, "pinned" | "updatedAt" | "id">): string {
  return Buffer.from(JSON.stringify([row.pinned ? 1 : 0, row.updatedAt.toISOString(), row.id]), "utf8").toString("base64url");
}

export function decodeConversationCursor(value: string): ConversationCursor {
  const invalid = new ApiProblem("VALIDATION", "the cursor is not valid", {
    errors: [{ parameter: "cursor", detail: "the cursor is not valid" }],
  });
  const decoded = parseJsonOrNull(Buffer.from(value, "base64url").toString("utf8"));
  if (!Array.isArray(decoded) || decoded.length !== 3) throw invalid;
  const [pinned, at, id] = decoded as unknown[];
  if ((pinned !== 0 && pinned !== 1) || typeof at !== "string" || typeof id !== "string") throw invalid;
  if (!id || id.length > CHAT_MAX_ID) throw invalid;
  const updatedAt = new Date(at);
  if (Number.isNaN(updatedAt.getTime())) throw invalid;
  return { pinned: pinned === 1, updatedAt, id };
}

export function conversationRunning(
  row: Pick<ConversationRow, "runId" | "runLeaseUntil">,
  now: Date = new Date(),
): boolean {
  return Boolean(row.runId) && row.runLeaseUntil !== null && row.runLeaseUntil.getTime() > now.getTime();
}

function summaryView(row: SummaryRow): ChatConversationSummary {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    pinned: row.pinned,
    preview: row.preview,
    messageCount: row.messageCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function conversationView(row: ConversationRow, now: Date = new Date()): ChatConversation {
  return { ...summaryView(row), settings: storedSettings(row.settings), running: conversationRunning(row, now) };
}

export async function ownedConversation(userId: string, id: string, q: Queryable = db): Promise<ConversationRow> {
  if (typeof id !== "string" || !id || id.length > CHAT_MAX_ID) throw new Error("NOT_FOUND");
  const row = await q.orm.public.ChatConversation.where({ id, userId }).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

async function assertChatModel(session: AuthenticatedSession, model: string): Promise<void> {
  const allowed = await chatModelIds(session);
  if (!allowed.includes(model)) throw invalidField("model", "the model is not available for chat");
}

export async function listConversations(input?: unknown): Promise<ChatConversationPage> {
  const session = await requireChat();
  const parsed = chatListSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ApiProblem("VALIDATION", undefined, { errors: fieldErrors(parsed.error, "query") });
  const cursor = parsed.data.cursor ? decodeConversationCursor(parsed.data.cursor) : null;
  const search = parsed.data.q ? containsPattern(parsed.data.q) : null;
  const wanted = CHAT_PAGE_SIZE + 1;
  const pageOf = (pinned: boolean, after: ConversationCursor | null, limit: number) => {
    let query = db.orm.public.ChatConversation.where({ userId: session.user.id, pinned });
    if (search) query = query.where((row) => row.title.ilike(search));
    if (after) {
      query = query.where((row, { fns }) =>
        fns.or(row.updatedAt.lt(after.updatedAt), fns.and(row.updatedAt.eq(after.updatedAt), row.id.lt(after.id))),
      );
    }
    return query
      .select(...SUMMARY_COLUMNS)
      .orderBy([(row) => row.updatedAt.desc(), (row) => row.id.desc()])
      .limit(limit)
      .all();
  };
  const pinned = !cursor || cursor.pinned ? await pageOf(true, cursor, wanted) : [];
  const unpinned =
    pinned.length < wanted ? await pageOf(false, cursor && !cursor.pinned ? cursor : null, wanted - pinned.length) : [];
  const rows = [...pinned, ...unpinned];
  const page = rows.slice(0, CHAT_PAGE_SIZE);
  const last = page.at(-1);
  return {
    rows: page.map(summaryView),
    nextCursor: rows.length > CHAT_PAGE_SIZE && last ? encodeConversationCursor(last) : null,
  };
}

export async function createConversation(input: unknown): Promise<ChatConversation> {
  const session = await requireChat();
  const parsed = chatCreateSchema.safeParse(input);
  if (!parsed.success) throw invalidBody(parsed.error);
  const body = parsed.data;
  await assertChatModel(session, body.model);
  const settings = mergeSettings(await defaultChatSettings(session), body.settings);
  const now = new Date();
  const row = await db.orm.public.ChatConversation.create({
    userId: session.user.id,
    title: body.title ?? "",
    titleSource: body.title ? "user" : "none",
    model: body.model,
    settings: settings as JsonObject,
    createdAt: now,
    updatedAt: now,
  });
  return conversationView(row, now);
}

async function finalizeDeadRun(row: ConversationRow, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const locked = await tx.orm.public.ChatConversation.where((conversation, { fns }) =>
      fns.and(
        conversation.id.eq(row.id),
        conversation.userId.eq(row.userId),
        conversation.runId.eq(row.runId),
        fns.or(conversation.runLeaseUntil.isNull(), conversation.runLeaseUntil.lt(now)),
      ),
    ).updateAndCount({ runId: "", runLeaseUntil: null });
    if (!locked) return false;
    const finalized = await tx.orm.public.ChatMessage.where({ conversationId: row.id, role: "assistant", finish: "" }).updateAndCount({
      finish: "error",
      error: { ...INTERRUPTED_ERROR },
    });
    return finalized > 0;
  });
}

async function loadMessages(conversationId: string) {
  return db.orm.public.ChatMessage.where({ conversationId })
    .orderBy((message) => message.seq.asc())
    .all();
}

export async function getConversation(id: string): Promise<ChatConversation> {
  const session = await requireChat();
  const now = new Date();
  let row = await ownedConversation(session.user.id, id);
  let messages = await loadMessages(row.id);
  const unfinished = messages.some((message) => message.role === "assistant" && message.finish === "");
  if (unfinished && !conversationRunning(row, now) && (await finalizeDeadRun(row, now))) {
    row = await ownedConversation(session.user.id, id);
    messages = await loadMessages(row.id);
  }
  return { ...conversationView(row, now), messages: messages.map(messageView) };
}

export async function updateConversation(id: string, patch: unknown): Promise<ChatConversation> {
  const session = await requireChat();
  const row = await ownedConversation(session.user.id, id);
  const parsed = chatPatchSchema.safeParse(patch);
  if (!parsed.success) throw invalidBody(parsed.error);
  const body = parsed.data;
  if (body.model !== undefined && body.model !== row.model) await assertChatModel(session, body.model);
  const changes = {
    ...(body.title !== undefined ? { title: body.title, titleSource: "user" } : {}),
    ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
    ...(body.model !== undefined ? { model: body.model } : {}),
    ...(body.settings !== undefined
      ? { settings: mergeSettings(storedSettings(row.settings), body.settings) as JsonObject }
      : {}),
  };
  if (!Object.keys(changes).length) return conversationView(row);
  const updated = await db.orm.public.ChatConversation.where({ id: row.id, userId: session.user.id }).update(changes);
  if (!updated) throw new Error("NOT_FOUND");
  return conversationView(updated);
}

export async function deleteConversation(id: string): Promise<void> {
  const session = await requireChat();
  const row = await ownedConversation(session.user.id, id);
  const objects = await db.orm.public.ChatAttachment.where({ conversationId: row.id, userId: session.user.id })
    .select("objectId")
    .all();
  for (const objectId of new Set(objects.map((object) => object.objectId))) await removeChatObject(objectId, session.user.id);
  await db.orm.public.ChatConversation.where({ id: row.id, userId: session.user.id }).deleteAndCount();
}
