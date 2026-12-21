import "server-only";
import db from "@/lib/db/prisma";
import type { JsonObject, JsonValue, Row } from "@/lib/db/types";
import { admit, allowModel, applyGuardrails, modelChain, withTrace } from "@/lib/gateway/access/gate";
import { GateError } from "@/lib/gateway/errors";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { newId } from "@/lib/gateway/core";
import { restoreClientChatStream, restoreClientJson } from "@/lib/gateway/safety/restore-client";
import { getObject } from "@/lib/gateway/storage/objects";
import { holdShutdown } from "@/lib/http/drain";
import { ApiProblem, fieldErrors } from "@/lib/http/problem";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { streamMcpChat, withoutMcpHistory } from "@/lib/mcp/chat-loop";
import { withoutFileSearchHistory } from "@/lib/rag/file-search-tool";
import { cancelQuietly } from "@/lib/utils/streams";
import { requireChat } from "@/lib/chat/access";
import { attachmentView, bindAttachments, claimAttachments, removeChatObject, storeGeneratedImage } from "@/lib/chat/attachments";
import {
  CHAT_AGENT,
  CHAT_ENDPOINT,
  CHAT_HEARTBEAT_MS,
  CHAT_MAX_ID,
  CHAT_MAX_USER_RUNS,
  CHAT_RUN_LEASE_MS,
  CHAT_RUN_RENEW_MS,
  CHAT_STOP_GRACE_MS,
  CHAT_STOPPING_PREFIX,
} from "@/lib/chat/constants";
import { INTERRUPTED_ERROR, ownedConversation } from "@/lib/chat/conversations";
import { chatError, CHAT_ERRORS } from "@/lib/chat/error-codes";
import { chatFailureCode, chatRefusal, logChatFailure, rejectsRequestShape } from "@/lib/chat/errors";
import { withoutNativeMedia } from "@/lib/chat/history";
import { messageView, previewOf, storedParts } from "@/lib/chat/messages";
import { noteModelLimit, type ChatModelLimit } from "@/lib/chat/model-capabilities";
import { chatRequestBody, textOf } from "@/lib/chat/request";
import { mergeSettings, selectsTools, storedSettings, withoutTools } from "@/lib/chat/settings";
import { chatModelIds, chatModelInfo } from "@/lib/chat/setup";
import { CHAT_PING, CHAT_STREAM_HEADERS, chatLoopSink, chatSse, pipeBlocks, type ChatSinkFailure, type ChatSinkState } from "@/lib/chat/stream";
import { fallbackTitle, generatedTitle, titleWithin, type TitleChoice } from "@/lib/chat/title";
import { chatToolsetFor, type ChatToolset } from "@/lib/chat/toolset";
import { chatUsageOf, ChatTurnBuilder, sealTranscript, withPartialAnswer, type TurnImage, type TurnSearchHit } from "@/lib/chat/turn";
import { turnCost, turnLogFloor } from "@/lib/chat/usage";
import { chatSendSchema } from "@/schemas/chat";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  ChatAttachment,
  ChatMessage,
  ChatMessagePart,
  ChatModel,
  ChatSendBody,
  ChatSettingsResolved,
  ChatStreamEvent,
  ChatUsage,
} from "@/types/chat";
import type { JsonMap, Principal } from "@/types/gateway";

type ConversationRow = Row<"ChatConversation">;
type MessageRow = Row<"ChatMessage">;
type AttachmentRow = Row<"ChatAttachment">;

type TurnTarget = { kind: "new" } | { kind: "retry"; assistant: MessageRow; user: MessageRow } | { kind: "edit"; user: MessageRow };

type TurnPlan = {
  target: TurnTarget;
  history: MessageRow[];
  attachments: AttachmentRow[];
  claim: string[];
  drop: string[];
  text: string;
};

type RunHandle = { runId: string; controller: AbortController; userId: string };

type BodyChanges = { model?: string; settings?: ChatSendBody["settings"] };

type LiveTurn = {
  session: AuthenticatedSession;
  conversation: ConversationRow;
  runId: string;
  controller: AbortController;
  signal: AbortSignal;
  principal: Principal;
  model: ChatModel;
  user: MessageRow;
  assistant: MessageRow;
  restored: Response;
  state: ChatSinkState;
  loopDone: Promise<void>;
  tools: ChatToolset;
  floor: Date | null;
  started: number;
  text: string;
  toolsOmitted: boolean;
  refusedRounds: number;
  renewal: ReturnType<typeof setInterval>;
};

export const CHAT_LOOP_SETTLE_MS = 30_000;
const LOOP_URL = "http://llmhub.chat/messages";
const RUNS_KEY = Symbol.for("llmhub.chat.runs");

function liveRuns(): Map<string, RunHandle> {
  const g = globalThis as unknown as Record<symbol, Map<string, RunHandle>>;
  g[RUNS_KEY] ??= new Map();
  return g[RUNS_KEY];
}

function forgetRun(conversationId: string, runId: string): void {
  if (liveRuns().get(conversationId)?.runId === runId) liveRuns().delete(conversationId);
}

function userRunCount(userId: string): number {
  let count = 0;
  for (const run of liveRuns().values()) if (run.userId === userId) count += 1;
  return count;
}

function tooManyRuns(): GateError {
  return new GateError(429, "concurrency_limit_exceeded", CHAT_ERRORS.CONCURRENCY_LIMIT_EXCEEDED.detail);
}

function assertRunSlot(userId: string): void {
  if (userRunCount(userId) >= CHAT_MAX_USER_RUNS) throw tooManyRuns();
}

function invalidField(field: string, detail: string): ApiProblem {
  return new ApiProblem("VALIDATION", detail, { errors: [{ pointer: `#/${field}`, detail }] });
}

export function chatPrincipal(session: AuthenticatedSession, conversationId: string): Principal {
  return { ...withTrace(consolePrincipal(session), CHAT_ENDPOINT), client: { session: conversationId, agent: CHAT_AGENT } };
}

async function withBodyChanges(
  session: AuthenticatedSession,
  row: ConversationRow,
  body: ChatSendBody,
): Promise<{ conversation: ConversationRow; changes: BodyChanges }> {
  const changes: BodyChanges = {};
  if (body.model !== undefined && body.model !== row.model) {
    if (!(await chatModelIds(session)).includes(body.model)) throw invalidField("model", "the model is not available for chat");
    changes.model = body.model;
  }
  if (body.settings !== undefined) changes.settings = body.settings;
  const settings = changes.settings ? (mergeSettings(storedSettings(row.settings), changes.settings) as JsonObject) : row.settings;
  return { conversation: { ...row, model: changes.model ?? row.model, settings }, changes };
}

async function loadMessages(conversationId: string): Promise<MessageRow[]> {
  return db.orm.public.ChatMessage.where({ conversationId })
    .orderBy((message) => message.seq.asc())
    .all();
}

export function resolveTarget(messages: readonly MessageRow[], body: Pick<ChatSendBody, "retryOf" | "editOf">): TurnTarget {
  if (body.retryOf) {
    const assistant = messages.find((message) => message.id === body.retryOf);
    if (!assistant) throw new Error("NOT_FOUND");
    if (assistant.role !== "assistant") throw invalidField("retryOf", "retryOf must name an assistant message");
    const user = [...messages].reverse().find((message) => message.role === "user" && message.seq < assistant.seq);
    if (!user) throw invalidField("retryOf", "the answer has no user message to answer again");
    return { kind: "retry", assistant, user };
  }
  if (body.editOf) {
    const user = messages.find((message) => message.id === body.editOf);
    if (!user) throw new Error("NOT_FOUND");
    if (user.role !== "user") throw invalidField("editOf", "editOf must name a user message");
    return { kind: "edit", user };
  }
  return { kind: "new" };
}

export function historyBefore(messages: readonly MessageRow[], target: TurnTarget): MessageRow[] {
  if (target.kind === "new") return [...messages];
  return messages.filter((message) => message.seq < target.user.seq);
}

function ordered<T extends { id: string }>(rows: readonly T[], ids: readonly string[]): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
}

async function boundAttachments(userId: string, message: MessageRow): Promise<AttachmentRow[]> {
  const rows = await db.orm.public.ChatAttachment.where({ userId, messageId: message.id }).all();
  const order = storedParts(message.parts).flatMap((part) => (part.type === "image" || part.type === "file" ? [part.attachment.id] : []));
  const listed = ordered(rows, order);
  return [...listed, ...rows.filter((row) => !order.includes(row.id))];
}

async function planTurn(userId: string, conversationId: string, body: ChatSendBody): Promise<TurnPlan> {
  const messages = await loadMessages(conversationId);
  const target = resolveTarget(messages, body);
  const history = historyBefore(messages, target);
  if (target.kind === "retry") {
    return {
      target,
      history,
      attachments: await boundAttachments(userId, target.user),
      claim: [],
      drop: [],
      text: textOf(storedParts(target.user.parts)),
    };
  }
  if (target.kind === "edit") {
    const bound = await boundAttachments(userId, target.user);
    if (body.attachmentIds === undefined) return { target, history, attachments: bound, claim: [], drop: [], text: body.text };
    const keep = new Set(bound.map((row) => row.id));
    const fresh = body.attachmentIds.filter((id) => !keep.has(id));
    const claimed = await claimAttachments(userId, fresh);
    return {
      target,
      history,
      attachments: ordered([...bound, ...claimed], body.attachmentIds),
      claim: fresh,
      drop: bound.filter((row) => !body.attachmentIds!.includes(row.id)).map((row) => row.id),
      text: body.text,
    };
  }
  const ids = body.attachmentIds ?? [];
  return { target, history, attachments: ordered(await claimAttachments(userId, ids), ids), claim: ids, drop: [], text: body.text };
}

function assertVision(model: ChatModel, plan: TurnPlan): void {
  if (model.vision === false && plan.attachments.some((row) => row.kind === "image")) throw new Error("VISION_UNSUPPORTED");
}

export function userParts(attachments: readonly AttachmentRow[], text: string): ChatMessagePart[] {
  const parts: ChatMessagePart[] = attachments.map((row) =>
    row.kind === "image" ? { type: "image", attachment: attachmentView(row), prompt: null } : { type: "file", attachment: attachmentView(row) },
  );
  if (text) parts.push({ type: "text", text });
  return parts;
}

async function claimRun(conversation: ConversationRow, userId: string): Promise<string> {
  const runId = newId();
  const now = new Date();
  const claimed = await db.orm.public.ChatConversation.where({ id: conversation.id, userId })
    .where((row, { fns }) => fns.or(row.runId.eq(""), row.runLeaseUntil.isNull(), row.runLeaseUntil.lt(now)))
    .updateAndCount({ runId, runLeaseUntil: new Date(now.getTime() + CHAT_RUN_LEASE_MS) });
  if (!claimed) throw new Error("CHAT_BUSY");
  await db.orm.public.ChatMessage.where({ conversationId: conversation.id, role: "assistant", finish: "" }).updateAndCount({
    finish: "error",
    error: { ...INTERRUPTED_ERROR },
  });
  return runId;
}

export type RunLease = "held" | "stopping" | "lost";

export function stoppingRunId(runId: string): string {
  return `${CHAT_STOPPING_PREFIX}${runId}`;
}

async function renewRun(conversationId: string, runId: string): Promise<RunLease> {
  const runLeaseUntil = new Date(Date.now() + CHAT_RUN_LEASE_MS);
  const held = await db.orm.public.ChatConversation.where({ id: conversationId, runId }).updateAndCount({ runLeaseUntil });
  if (held > 0) return "held";
  const stopping = await db.orm.public.ChatConversation.where({ id: conversationId, runId: stoppingRunId(runId) }).updateAndCount({
    runLeaseUntil,
  });
  return stopping > 0 ? "stopping" : "lost";
}

async function releaseRun(conversationId: string, runId: string): Promise<void> {
  await db.orm.public.ChatConversation.where({ id: conversationId })
    .where((row) => row.runId.in([runId, stoppingRunId(runId)]))
    .updateAndCount({ runId: "", runLeaseUntil: null });
}

async function commitTurn(input: {
  conversation: ConversationRow;
  runId: string;
  plan: TurnPlan;
  model: string;
  changes: BodyChanges;
}): Promise<{ user: MessageRow; assistant: MessageRow }> {
  const { conversation, plan } = input;
  const parts = userParts(plan.attachments, plan.text);
  const now = new Date();
  return db.transaction(async (tx) => {
    const owned = await tx.orm.public.ChatConversation.where({ id: conversation.id, runId: input.runId })
      .select("id", "settings")
      .forUpdate()
      .first();
    if (!owned) throw new Error("CHAT_BUSY");
    const top = await tx.orm.public.ChatMessage.where({ conversationId: conversation.id }).aggregate((aggregate) => ({
      seq: aggregate.max("seq"),
    }));
    const seq = Number(top.seq ?? 0);
    let user: MessageRow;
    if (plan.target.kind === "retry") {
      const from = plan.target.assistant.seq;
      await tx.orm.public.ChatMessage.where({ conversationId: conversation.id })
        .where((row) => row.seq.gte(from))
        .deleteAndCount();
      user = plan.target.user;
    } else if (plan.target.kind === "edit") {
      const edited = plan.target.user;
      await tx.orm.public.ChatMessage.where({ conversationId: conversation.id })
        .where((row) => row.seq.gt(edited.seq))
        .deleteAndCount();
      if (plan.drop.length) {
        await tx.orm.public.ChatAttachment.where({ messageId: edited.id })
          .where((row) => row.id.in(plan.drop))
          .deleteAndCount();
      }
      const updated = await tx.orm.public.ChatMessage.where({ id: edited.id }).update({ parts: parts as unknown as JsonValue });
      if (!updated) throw new Error("NOT_FOUND");
      user = updated;
      await bindAttachments(tx, plan.claim, { conversationId: conversation.id, messageId: edited.id });
    } else {
      user = await tx.orm.public.ChatMessage.create({
        conversationId: conversation.id,
        seq: seq + 1,
        role: "user",
        model: "",
        parts: parts as unknown as JsonValue,
        createdAt: now,
      });
      await bindAttachments(tx, plan.claim, { conversationId: conversation.id, messageId: user.id });
    }
    const assistant = await tx.orm.public.ChatMessage.create({
      conversationId: conversation.id,
      seq: seq + (plan.target.kind === "new" ? 2 : 1),
      role: "assistant",
      model: input.model,
      finish: "",
      createdAt: now,
    });
    const counted = await tx.orm.public.ChatMessage.where({ conversationId: conversation.id }).aggregate((aggregate) => ({
      total: aggregate.count(),
    }));
    await tx.orm.public.ChatConversation.where({ id: conversation.id }).updateAndCount({
      messageCount: Number(counted.total ?? 0),
      preview: previewOf(storedParts(user.parts)),
      updatedAt: now,
      ...(input.changes.model !== undefined ? { model: input.changes.model } : {}),
      ...(input.changes.settings !== undefined
        ? { settings: mergeSettings(storedSettings(owned.settings), input.changes.settings) as JsonObject }
        : {}),
    });
    return { user, assistant };
  });
}

export function historyForTools(body: JsonMap, tools: Pick<ChatToolset, "toolNames" | "search">): JsonMap {
  const messages = (Array.isArray(body.messages) ? body.messages : []) as JsonMap[];
  const kept = withoutMcpHistory(messages, tools.toolNames);
  return { ...body, messages: tools.search ? kept : withoutFileSearchHistory(kept) };
}

async function storeImages(turn: LiveTurn, builder: ChatTurnBuilder, images: readonly TurnImage[]): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  const userId = turn.session.user.id;
  for (const image of images) {
    let attachment: ChatAttachment;
    try {
      const object = await getObject(image.fileId);
      if (!object || object.owner !== userId || !object.contentType.startsWith("image/")) continue;
      attachment = await storeGeneratedImage({
        userId,
        conversationId: turn.conversation.id,
        messageId: turn.assistant.id,
        name: object.filename,
        mimeType: object.contentType,
        payload: object.payload,
      });
    } catch (err) {
      logger.warn("chat.image_store_failed", { conversationId: turn.conversation.id, ...errorFields(err) });
      continue;
    }
    await removeChatObject(image.fileId, userId);
    events.push(...builder.image(attachment, image.prompt));
  }
  return events;
}

async function citationSource(turn: LiveTurn, hits: readonly TurnSearchHit[]): Promise<(fileId: string) => string> {
  const names = turn.tools.storeNames;
  const all = [...names.values()].join(", ");
  if (names.size <= 1) return () => all;
  const ids = [...new Set(hits.map((hit) => hit.fileId).filter(Boolean))];
  const rows = ids.length
    ? await db.orm.public.VectorStoreFile.where((file) => file.fileId.in(ids))
        .where((file) => file.storeId.in([...names.keys()]))
        .select("fileId", "storeId")
        .all()
    : [];
  const stores = new Map(rows.map((row) => [row.fileId, row.storeId]));
  return (fileId) => names.get(stores.get(fileId) ?? "") ?? all;
}

async function settleLoop(done: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lapse = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, CHAT_LOOP_SETTLE_MS, false);
  });
  try {
    return await Promise.race([done.then(() => true), lapse]);
  } finally {
    clearTimeout(timer);
  }
}

async function saveTitle(turn: LiveTurn, title: string): Promise<boolean> {
  const saved = await db.orm.public.ChatConversation.where({
    id: turn.conversation.id,
    userId: turn.session.user.id,
    titleSource: "none",
  }).updateAndCount({
    title,
    titleSource: "auto",
  });
  return saved > 0;
}

async function replaceAutoTitle(turn: LiveTurn, shown: string, title: string): Promise<void> {
  await db.orm.public.ChatConversation.where({
    id: turn.conversation.id,
    userId: turn.session.user.id,
    titleSource: "auto",
    title: shown,
  }).updateAndCount({ title });
}

async function keepWorkingTitle(turn: LiveTurn): Promise<void> {
  const title = fallbackTitle(turn.text);
  if (turn.conversation.titleSource !== "none" || turn.conversation.title || !title) return;
  await db.orm.public.ChatConversation.where({
    id: turn.conversation.id,
    userId: turn.session.user.id,
    titleSource: "none",
    title: "",
  }).updateAndCount({ title });
}

function startTitle(turn: LiveTurn, answerText: string): Promise<TitleChoice> | null {
  const fallback = fallbackTitle(turn.text);
  if (turn.conversation.titleSource !== "none" || !fallback) return null;
  const pending = generatedTitle({
    session: turn.session,
    conversationId: turn.conversation.id,
    model: turn.model.id,
    userText: turn.text,
    answerText,
  });
  return titleWithin(pending, fallback);
}

async function titleFor(turn: LiveTurn, choice: Promise<TitleChoice>): Promise<string | null> {
  try {
    const { title, late } = await choice;
    if (!title || !(await saveTitle(turn, title))) return null;
    if (late) {
      holdShutdown(
        late
          .then((better) => (better ? replaceAutoTitle(turn, title, better) : undefined))
          .catch((err: unknown) => logger.warn("chat.title_store_failed", { conversationId: turn.conversation.id, ...errorFields(err) })),
      );
    }
    return title;
  } catch (err) {
    logger.warn("chat.title_store_failed", { conversationId: turn.conversation.id, ...errorFields(err) });
    return null;
  }
}

async function finishAssistant(
  turn: LiveTurn,
  input: { parts: ChatMessagePart[]; transcript: JsonMap[]; usage: ChatUsage | null; finish: string; error: JsonMap | null },
): Promise<ChatMessage> {
  const row = await db.orm.public.ChatMessage.where({ id: turn.assistant.id }).update({
    parts: input.parts as unknown as JsonValue,
    transcript: input.transcript as unknown as JsonValue,
    usage: (input.usage ?? {}) as unknown as JsonValue,
    finish: input.finish,
    error: (input.error ?? {}) as unknown as JsonValue,
  });
  const preview = previewOf(input.parts);
  if (row && preview) await db.orm.public.ChatConversation.where({ id: turn.conversation.id }).updateAndCount({ preview });
  return messageView(
    row ?? {
      ...turn.assistant,
      parts: input.parts as unknown as JsonValue,
      usage: (input.usage ?? {}) as unknown as JsonValue,
      finish: input.finish,
      error: (input.error ?? {}) as unknown as JsonValue,
    },
  );
}

function fallbackMessage(turn: LiveTurn, parts: ChatMessagePart[]): ChatMessage {
  return { ...messageView(turn.assistant), parts, finish: "error", error: chatError("INTERNAL_ERROR") };
}

function answered(message: ChatMessage): boolean {
  return message.finish !== "error" && message.finish !== "stopped";
}

async function runTurn(turn: LiveTurn, emit: (event: ChatStreamEvent) => void, ping: () => void): Promise<void> {
  const heartbeat = setInterval(ping, CHAT_HEARTBEAT_MS);
  const builder = new ChatTurnBuilder();
  const reader = turn.restored.body!.getReader();
  const stop = () => void cancelQuietly(reader);
  turn.signal.addEventListener("abort", stop, { once: true });
  let crashed = false;
  try {
    emit({
      event: "message.start",
      data: {
        user: messageView(turn.user),
        assistant: { id: turn.assistant.id, model: turn.model.id, createdAt: turn.assistant.createdAt.toISOString() },
        ...(turn.toolsOmitted ? { toolsOmitted: true } : {}),
      },
    });
    if (turn.signal.aborted) stop();
    for await (const block of pipeBlocks(reader)) {
      const { events, end } = builder.take(block);
      for (const event of events) emit(event);
      if (end?.images.length) for (const event of await storeImages(turn, builder, end.images)) emit(event);
      if (end?.hits.length) for (const event of builder.cite(end.hits, await citationSource(turn, end.hits))) emit(event);
    }
  } catch (err) {
    crashed = true;
    logger.error("chat.turn_failed", { conversationId: turn.conversation.id, ...errorFields(err) });
  } finally {
    turn.signal.removeEventListener("abort", stop);
  }
  try {
    if (!(await settleLoop(turn.loopDone))) logger.warn("chat.loop_unsettled", { conversationId: turn.conversation.id });
    const stopped = turn.signal.aborted;
    if (crashed && !stopped) builder.fail("INTERNAL_ERROR");
    builder.close(stopped);
    const outcome = builder.outcome({ stopped, toolLimit: turn.state.toolLimit });
    const titling = outcome.finish === "error" || outcome.finish === "stopped" ? null : startTitle(turn, textOf(builder.parts));
    const transcript = sealTranscript(
      withPartialAnswer(restoreClientJson(turn.principal.trace, turn.state.transcript ?? []), builder.partialText),
    );
    const cost = await turnCost({
      userId: turn.session.user.id,
      conversationId: turn.conversation.id,
      after: turn.floor,
      expectedRounds: builder.modelRounds + turn.refusedRounds,
    }).catch((err: unknown) => {
      logger.warn("chat.cost_failed", { conversationId: turn.conversation.id, ...errorFields(err) });
      return { costUsd: null, usage: null };
    });
    const extra = { costUsd: cost.costUsd, durationMs: Date.now() - turn.started };
    const usage = chatUsageOf(builder.usage, extra) ?? chatUsageOf(cost.usage, extra);
    if (usage) emit({ event: "usage", data: usage });
    let message: ChatMessage;
    try {
      message = await finishAssistant(turn, { parts: builder.parts, transcript, usage, finish: outcome.finish, error: outcome.error });
    } catch (err) {
      logger.error("chat.turn_store_failed", { conversationId: turn.conversation.id, ...errorFields(err) });
      message = fallbackMessage(turn, builder.parts);
    }
    if (titling && answered(message)) {
      const title = await titleFor(turn, titling);
      if (title) emit({ event: "title", data: { title } });
    } else if (!titling) {
      await keepWorkingTitle(turn).catch((err: unknown) =>
        logger.warn("chat.title_store_failed", { conversationId: turn.conversation.id, ...errorFields(err) }),
      );
    }
    if (message.error) emit({ event: "error", data: message.error });
    emit({ event: "message.end", data: { message } });
  } catch (err) {
    logger.error("chat.turn_finish_failed", { conversationId: turn.conversation.id, ...errorFields(err) });
    const message = fallbackMessage(turn, builder.parts);
    emit({ event: "error", data: message.error! });
    emit({ event: "message.end", data: { message } });
  } finally {
    clearInterval(heartbeat);
    clearInterval(turn.renewal);
    forgetRun(turn.conversation.id, turn.runId);
    await releaseRun(turn.conversation.id, turn.runId).catch((err: unknown) =>
      logger.warn("chat.lease_release_failed", { conversationId: turn.conversation.id, ...errorFields(err) }),
    );
  }
}

function keepLease(conversationId: string, runId: string, controller: AbortController): ReturnType<typeof setInterval> {
  return setInterval(() => {
    void renewRun(conversationId, runId)
      .then((lease) => {
        if (lease !== "held") controller.abort();
      })
      .catch((err: unknown) => logger.warn("chat.lease_renew_failed", { conversationId, ...errorFields(err) }));
  }, CHAT_RUN_RENEW_MS);
}

function enqueued(controller: ReadableStreamDefaultController<Uint8Array>, bytes: Uint8Array): boolean {
  try {
    controller.enqueue(bytes);
    return true;
  } catch {
    return false;
  }
}

function closed(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
  try {
    controller.close();
    return true;
  } catch {
    return false;
  }
}

function turnResponse(turn: LiveTurn): Response {
  const encoder = new TextEncoder();
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (text: string) => {
        if (open) open = enqueued(controller, encoder.encode(text));
      };
      const task = runTurn(
        turn,
        (event) => write(chatSse(event)),
        () => write(CHAT_PING),
      ).finally(() => {
        if (open) open = !closed(controller);
      });
      holdShutdown(task);
    },
    cancel() {
      open = false;
      turn.controller.abort();
    },
  });
  return new Response(body, { headers: CHAT_STREAM_HEADERS });
}

function plainRequest(body: JsonMap, model: ChatModel): JsonMap {
  if (model.reasoning !== null || body.reasoning_effort === undefined) return body;
  const plain: JsonMap = { ...body };
  delete plain.reasoning_effort;
  return plain;
}

type Fallback = { settings: ChatSettingsResolved; request: JsonMap; learned: ChatModelLimit | null; toolsOmitted: boolean };

export function turnFallbacks(input: { request: JsonMap; settings: ChatSettingsResolved; model: ChatModel; toolsOffered: boolean }): Fallback[] {
  const { request, settings, model, toolsOffered } = input;
  const bare = withoutTools(settings);
  const plain = plainRequest(request, model);
  const fallbacks: Fallback[] = [];
  if (toolsOffered || plain !== request) {
    fallbacks.push({
      settings: bare,
      request: plain,
      learned: toolsOffered && plain === request && model.tools === null ? "tools" : null,
      toolsOmitted: toolsOffered,
    });
  }
  const cut = withoutNativeMedia(plain, model.vision === null);
  if (cut.files + cut.images > 0) {
    const learned = cut.images === 0 ? "files" : cut.files === 0 ? "vision" : null;
    fallbacks.push({ settings: bare, request: cut.body, learned, toolsOmitted: toolsOffered });
  }
  return fallbacks;
}

function sinkFailureCode(conversationId: string): (failure: ChatSinkFailure) => string {
  return (failure) => {
    const code = failure.cause === undefined ? "UPSTREAM_ERROR" : chatFailureCode(failure.cause);
    const cause =
      failure.cause === undefined
        ? new GateError(502, "upstream_error", failure.message, { upstreamCode: failure.code ?? undefined })
        : failure.cause;
    logChatFailure("chat.turn_failed_upstream", code, cause, { conversationId });
    return code;
  };
}

async function startTurn(req: Request, conversationId: string, input: unknown): Promise<Response> {
  const session = await requireChat();
  const parsed = chatSendSchema.safeParse(input);
  if (!parsed.success) throw new ApiProblem("VALIDATION", undefined, { errors: fieldErrors(parsed.error) });
  const body = parsed.data;
  const userId = session.user.id;
  assertRunSlot(userId);
  const { conversation, changes } = await withBodyChanges(session, await ownedConversation(userId, conversationId), body);
  const model = await chatModelInfo(session, conversation.model);
  if (!model) throw invalidField("model", "the model is not available for chat");
  assertVision(model, await planTurn(userId, conversation.id, body));
  const runId = await claimRun(conversation, userId);
  if (userRunCount(userId) >= CHAT_MAX_USER_RUNS) {
    await releaseRun(conversation.id, runId);
    throw tooManyRuns();
  }
  const controller = new AbortController();
  liveRuns().set(conversation.id, { runId, controller, userId });
  const renewal = keepLease(conversation.id, runId, controller);
  try {
    const plan = await planTurn(userId, conversation.id, body);
    assertVision(model, plan);
    const principal = chatPrincipal(session, conversation.id);
    allowModel(principal, model.id);
    await admit(principal);
    const floor = await turnLogFloor(userId, conversation.id);
    const signal = AbortSignal.any([controller.signal, req.signal]);
    const settings = storedSettings(conversation.settings);
    const requestBody = await chatRequestBody({
      conversationId: conversation.id,
      model,
      settings,
      history: plan.history,
      user: { text: plan.text, attachments: plan.attachments },
      principal,
    });
    const { body: screened, output } = await applyGuardrails(requestBody, principal);
    const aliases = modelChain(principal, model.id, screened);
    const state: ChatSinkState = { toolLimit: false, transcript: null };
    let markDone: () => void = () => {};
    const loopDone = new Promise<void>((resolve) => {
      markDone = resolve;
    });
    const toolsetFor = (chosen: ChatSettingsResolved) =>
      chatToolsetFor({ principal, session, settings: chosen, model: model.id, aliases, outputGuard: output });
    const open = async (tools: ChatToolset, request: JsonMap) => {
      try {
        return await streamMcpChat({
          req: new Request(LOOP_URL, { method: "POST", signal }),
          ctx: {
            principal,
            model: model.id,
            aliases,
            outputGuard: output,
            toolset: tools.toolset,
            maxCost: null,
            signal,
            hubInstruction: false,
          },
          body: tools.withTools(historyForTools(request, tools)),
          sink: async () =>
            chatLoopSink({
              label: tools.label,
              imageTool: tools.imageTool,
              state,
              onDone: () => markDone(),
              failureCode: sinkFailureCode(conversation.id),
            }),
        });
      } catch (err) {
        await tools.toolset.executor.close();
        throw err;
      }
    };
    const started = Date.now();
    let tools = await toolsetFor(model.tools === false ? withoutTools(settings) : settings);
    let toolsOmitted = model.tools === false && selectsTools(settings);
    let refusedRounds = 0;
    let streamed: Response;
    try {
      streamed = await open(tools, screened);
    } catch (err) {
      const offered = tools.toolset.tools.length > 0;
      const fallbacks = turnFallbacks({ request: screened, settings, model, toolsOffered: offered });
      if (!fallbacks.length || !rejectsRequestShape(err)) throw err;
      let reopened: Response | null = null;
      for (const fallback of fallbacks) {
        if (signal.aborted) throw err;
        logChatFailure("chat.plain_retry", chatFailureCode(err), err, {
          conversationId: conversation.id,
          model: model.id,
          attempt: refusedRounds + 1,
        });
        refusedRounds += 1;
        tools = offered ? await toolsetFor(fallback.settings) : tools;
        try {
          reopened = await open(tools, fallback.request);
        } catch (again) {
          if (!rejectsRequestShape(again)) throw err;
          continue;
        }
        toolsOmitted = toolsOmitted || fallback.toolsOmitted;
        if (fallback.learned) noteModelLimit(model.id, fallback.learned);
        break;
      }
      if (!reopened) throw err;
      streamed = reopened;
    }
    const restored = restoreClientChatStream(principal.trace, streamed);
    let committed: { user: MessageRow; assistant: MessageRow };
    try {
      committed = await commitTurn({ conversation, runId, plan, model: model.id, changes });
    } catch (err) {
      await cancelQuietly(restored.body);
      throw err;
    }
    return turnResponse({
      session,
      conversation,
      runId,
      controller,
      signal,
      principal,
      model,
      user: committed.user,
      assistant: committed.assistant,
      restored,
      state,
      loopDone,
      tools,
      floor,
      started,
      text: plan.text,
      toolsOmitted,
      refusedRounds,
      renewal,
    });
  } catch (err) {
    clearInterval(renewal);
    forgetRun(conversation.id, runId);
    await releaseRun(conversation.id, runId);
    throw err;
  }
}

export async function sendChatMessage(req: Request, conversationId: string, input: unknown): Promise<Response> {
  try {
    return await startTurn(req, conversationId, input);
  } catch (err) {
    throw chatRefusal(err, { conversationId: String(conversationId).slice(0, CHAT_MAX_ID) });
  }
}

export async function stopChat(conversationId: string): Promise<void> {
  const session = await requireChat();
  const row = await ownedConversation(session.user.id, conversationId);
  if (!row.runId || row.runId.startsWith(CHAT_STOPPING_PREFIX)) return;
  const local = liveRuns().get(row.id);
  if (local?.runId === row.runId) local.controller.abort();
  await db.orm.public.ChatConversation.where({ id: row.id, userId: session.user.id, runId: row.runId }).updateAndCount({
    runId: stoppingRunId(row.runId),
    runLeaseUntil: new Date(Date.now() + CHAT_STOP_GRACE_MS),
  });
}
