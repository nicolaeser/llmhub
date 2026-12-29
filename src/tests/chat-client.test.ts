import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createTranslator } from "next-intl";
import {
  closeRun,
  createSseParser,
  EMPTY_RUN,
  reduceRunEvents,
  runMessages,
  startedAssistant,
  type ChatRun,
} from "@/app/(app)/chat/_components/chat-stream";
import {
  accessError,
  activeToolCount,
  busyRetryDelay,
  chatErrorText,
  checkFiles,
  compareConversations,
  draftEmpty,
  EMPTY_DRAFT,
  fileType,
  groupConversations,
  mergeConversationPage,
  mergeDrafts,
  messagesBefore,
  openAnswerId,
  plainPreview,
  previewText,
  problemCode,
  refreshConversationPage,
  reuseMessages,
  SEND_ERROR_CODES,
  sendErrorCode,
  sendLanded,
  shownConversations,
  shownUpdate,
  signedOutError,
  staleSetupError,
  stashDrafts,
  stashedDrafts,
  titlePending,
  uploadFailure,
  upsertConversation,
  usableSettings,
  userMessageBefore,
  withConversation,
  withUpload,
  type ChatDraft,
  type PendingUpload,
} from "@/app/(app)/chat/_components/chat-view";
import type { ChatConversation, ChatConversationSummary, ChatMessage, ChatSetup, ChatStreamEvent } from "@/types/chat";

const encoder = new TextEncoder();

const root = fileURLToPath(new URL("../..", import.meta.url));

function chatTexts(locale: "en" | "de") {
  const messages = JSON.parse(readFileSync(path.join(root, `lang/${locale}/Chat.json`), "utf8"));
  return createTranslator({ locale, messages: { Chat: messages }, namespace: "Chat" });
}

const user: ChatMessage = {
  id: "msg-user",
  role: "user",
  createdAt: "2026-12-10T10:00:00.000Z",
  model: null,
  parts: [{ type: "text", text: "Grüße, draw a cat 🐈" }],
  usage: null,
  finish: null,
  error: null,
};

const attachment = {
  id: "att-1",
  name: "cat.png",
  mimeType: "image/png",
  size: 2048,
  kind: "image" as const,
  width: 512,
  height: 512,
};

const usage = { prompt: 12, completion: 30, total: 42, cached: null, reasoning: 4, costUsd: 0.0012, durationMs: 900 };

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const finalMessage: ChatMessage = {
  id: "msg-assistant",
  role: "assistant",
  createdAt: "2026-12-10T10:00:01.000Z",
  model: "gpt-test",
  parts: [{ type: "text", text: "stored" }],
  usage,
  finish: "stop",
  error: null,
};

const SCRIPT =
  frame("message.start", { user, assistant: { id: "msg-assistant", model: "gpt-test", createdAt: "2026-12-10T10:00:01.000Z" } }) +
  ": ping\n\n" +
  frame("reasoning.delta", { text: "Thinking about " }) +
  frame("reasoning.delta", { text: "cats." }) +
  frame("text.delta", { text: "Sure, " }) +
  frame("text.delta", { text: "here it is." }) +
  frame("tool.start", {
    callId: "call-1",
    server: "media",
    serverName: "Media",
    tool: "generate_image",
    title: "Generate image",
    arguments: '{"prompt":"a cat"}',
  }) +
  frame("future.event", { anything: true }) +
  frame("tool.end", { callId: "call-1", status: "ok", output: "done", durationMs: 1200 }) +
  frame("image", { attachment, prompt: "a cat" }) +
  frame("text.delta", { text: "Ünïcode ✓" }) +
  frame("citation", { index: 1, title: "cats.pdf", source: "Pets", url: null, snippet: "Cats purr." }) +
  frame("usage", usage) +
  frame("title", { title: "Cat drawing" }) +
  frame("message.end", { message: finalMessage });

function parseWhole(text: string | Uint8Array): ChatStreamEvent[] {
  const parser = createSseParser();
  return [...parser.push(text), ...parser.flush()];
}

test("the SSE parser yields every known event in order and skips heartbeats and unknown events", () => {
  const events = parseWhole(SCRIPT);
  assert.deepEqual(
    events.map((event) => event.event),
    [
      "message.start",
      "reasoning.delta",
      "reasoning.delta",
      "text.delta",
      "text.delta",
      "tool.start",
      "tool.end",
      "image",
      "text.delta",
      "citation",
      "usage",
      "title",
      "message.end",
    ],
  );
});

test("the SSE parser gives the same events when the bytes are split at any position", () => {
  const bytes = encoder.encode(SCRIPT);
  const expected = parseWhole(SCRIPT);
  for (let cut = 1; cut < bytes.length; cut += 1) {
    const parser = createSseParser();
    const events = [...parser.push(bytes.slice(0, cut)), ...parser.push(bytes.slice(cut)), ...parser.flush()];
    assert.deepEqual(events, expected, `split at byte ${cut}`);
  }
});

test("the SSE parser handles byte-by-byte input, CRLF and CR line endings, and multi-line data", () => {
  const text =
    'event: text.delta\r\ndata: {"text":\r\ndata: "a"}\r\n\r\n' +
    'event: title\rdata: {"title": "T"}\r\r' +
    ":comment only\n\n" +
    "event: text.delta\ndata: not json\n\n" +
    "event: text.delta\ndata: [1, 2]\n\n" +
    'data: {"text": "no event name"}\n\n' +
    "event: usage\ndata:" +
    JSON.stringify(usage);
  const bytes = encoder.encode(text);
  const parser = createSseParser();
  const events: ChatStreamEvent[] = [];
  for (const byte of bytes) events.push(...parser.push(new Uint8Array([byte])));
  events.push(...parser.flush());
  assert.deepEqual(events, [
    { event: "text.delta", data: { text: "a" } },
    { event: "title", data: { title: "T" } },
    { event: "usage", data: usage },
  ]);
});

test("the reducer folds a full stream into ordered parts and lets message.end replace the draft", () => {
  const events = parseWhole(SCRIPT);
  const beforeEnd = reduceRunEvents(EMPTY_RUN, events.slice(0, -1));
  assert.equal(beforeEnd.ended, false);
  assert.equal(beforeEnd.user?.id, "msg-user");
  assert.equal(beforeEnd.title, "Cat drawing");
  assert.deepEqual(beforeEnd.usage, usage);
  const assistant = beforeEnd.assistant;
  assert.ok(assistant);
  assert.equal(assistant.finish, null);
  assert.deepEqual(assistant.usage, usage);
  assert.deepEqual(assistant.parts, [
    { type: "reasoning", text: "Thinking about cats.", durationMs: null },
    { type: "text", text: "Sure, here it is." },
    {
      type: "tool",
      callId: "call-1",
      server: "media",
      serverName: "Media",
      tool: "generate_image",
      title: "Generate image",
      arguments: '{"prompt":"a cat"}',
      status: "ok",
      output: "done",
      durationMs: 1200,
    },
    { type: "image", attachment, prompt: "a cat" },
    { type: "text", text: "Ünïcode ✓" },
    { type: "citation", index: 1, title: "cats.pdf", source: "Pets", url: null, snippet: "Cats purr." },
  ]);

  const done = reduceRunEvents(beforeEnd, events.slice(-1));
  assert.equal(done.ended, true);
  assert.deepEqual(done.assistant, finalMessage);
  assert.deepEqual(runMessages(done, null), [user, finalMessage]);
  assert.equal(reduceRunEvents(done, [{ event: "text.delta", data: { text: "late" } }]), done);
});

test("a text delta after a tool starts a new text part and tool.end updates the matching call only", () => {
  const start: ChatStreamEvent = {
    event: "message.start",
    data: { user, assistant: { id: "a", model: "m", createdAt: user.createdAt } },
  };
  const tool = (callId: string): ChatStreamEvent => ({
    event: "tool.start",
    data: { callId, server: "s", serverName: "S", tool: "t", title: "T", arguments: "{}" },
  });
  const run = reduceRunEvents(EMPTY_RUN, [
    start,
    { event: "text.delta", data: { text: "one" } },
    tool("c1"),
    tool("c2"),
    { event: "tool.end", data: { callId: "c2", status: "denied", output: null, durationMs: 5 } },
    { event: "text.delta", data: { text: "two" } },
    { event: "reasoning.delta", data: { text: "think" } },
    { event: "text.delta", data: { text: "three" } },
  ]);
  const parts = run.assistant?.parts ?? [];
  assert.deepEqual(
    parts.map((part) => part.type),
    ["text", "tool", "tool", "text", "reasoning", "text"],
  );
  const [, first, second] = parts;
  assert.equal(first.type === "tool" && first.status, "running");
  assert.equal(second.type === "tool" && second.status, "denied");
});

test("an error event is kept for display and the stored message.end still wins", () => {
  const failed: ChatMessage = {
    ...finalMessage,
    parts: [{ type: "text", text: "partial" }],
    finish: "error",
    error: { code: "UPSTREAM_ERROR", detail: "The model failed." },
  };
  const run = reduceRunEvents(EMPTY_RUN, [
    { event: "message.start", data: { user, assistant: { id: "msg-assistant", model: "m", createdAt: user.createdAt } } },
    { event: "text.delta", data: { text: "partial" } },
    { event: "error", data: { code: "UPSTREAM_ERROR", detail: "The model failed." } },
  ]);
  assert.deepEqual(run.error, { code: "UPSTREAM_ERROR", detail: "The model failed." });
  assert.deepEqual(run.assistant?.error, { code: "UPSTREAM_ERROR", detail: "The model failed." });
  assert.equal(run.assistant?.finish, null);
  const ended = reduceRunEvents(run, [{ event: "message.end", data: { message: failed } }]);
  assert.deepEqual(ended.assistant, failed);
});

test("closing a run locally marks it stopped or interrupted and settles running tools", () => {
  const run: ChatRun = reduceRunEvents(EMPTY_RUN, [
    { event: "message.start", data: { user, assistant: { id: "a", model: "m", createdAt: user.createdAt } } },
    { event: "text.delta", data: { text: "half" } },
    {
      event: "tool.start",
      data: { callId: "c", server: "s", serverName: "S", tool: "t", title: "T", arguments: "{}" },
    },
  ]);
  const stopped = closeRun(run, "stopped");
  assert.equal(stopped.ended, true);
  assert.equal(stopped.assistant?.finish, "stopped");
  assert.equal(stopped.assistant?.error, null);
  const tool = stopped.assistant?.parts[1];
  assert.equal(tool?.type === "tool" && tool.status, "error");

  const interrupted = closeRun(run, "interrupted");
  assert.equal(interrupted.assistant?.finish, "error");
  assert.equal(interrupted.assistant?.error?.code, "INTERRUPTED");
  assert.equal(closeRun(stopped, "interrupted"), stopped);
  assert.deepEqual(closeRun(EMPTY_RUN, "stopped"), { ...EMPTY_RUN, ended: true });
});

test("a run shows a waiting answer until the stream names the real one", () => {
  const waiting = startedAssistant({ id: "waiting", model: "m", createdAt: user.createdAt });
  const pending = { ...user, id: "pending-user" };
  assert.deepEqual(
    runMessages(EMPTY_RUN, pending, waiting).map((message) => message.id),
    ["pending-user", "waiting"],
  );
  const started = reduceRunEvents(EMPTY_RUN, [
    { event: "message.start", data: { user, assistant: { id: "a", model: "m", createdAt: user.createdAt } } },
  ]);
  assert.deepEqual(
    runMessages(started, pending, waiting).map((message) => message.id),
    ["msg-user", "a"],
  );
  assert.deepEqual(
    runMessages(closeRun(EMPTY_RUN, "stopped"), pending, waiting).map((message) => message.id),
    ["pending-user"],
  );
  assert.deepEqual(
    runMessages(EMPTY_RUN, null).map((message) => message.id),
    [],
  );
});

test("rail previews drop markdown syntax but keep the words", () => {
  assert.equal(plainPreview("Ich habe **readme.md** gelesen"), "Ich habe readme.md gelesen");
  assert.equal(
    plainPreview("Laut Produkthandbuch gilt: - Reisekosten für Bahnfahrten"),
    "Laut Produkthandbuch gilt: Reisekosten für Bahnfahrten",
  );
  assert.equal(plainPreview("## Plan Use `withRetry()` and [the docs](https://example.test)"), "Plan Use withRetry() and the docs");
  assert.equal(plainPreview("Absatz 1: Dies ist *wichtig* - wirklich"), "Absatz 1: Dies ist wichtig - wirklich");
});

test("a conversation updated within the last clock tick reads as now, never in the future", () => {
  const now = new Date("2026-12-10T10:00:00Z");
  assert.equal(shownUpdate("2026-12-10T10:00:13Z", now, 60_000), now);
  assert.equal(shownUpdate("2026-12-10T09:59:30Z", now, 60_000), now);
  assert.equal(shownUpdate("not a date", now, 60_000), now);
  assert.equal(shownUpdate("2026-12-10T09:58:00Z", now, 60_000).toISOString(), "2026-12-10T09:58:00.000Z");
});

function summary(id: string, updatedAt: string, pinned = false): ChatConversationSummary {
  return {
    id,
    title: id,
    model: "m",
    pinned,
    preview: "",
    messageCount: 2,
    createdAt: updatedAt,
    updatedAt,
  };
}

test("conversations group by calendar day in the console time zone with pinned first", () => {
  const now = new Date("2026-12-10T10:00:00.000Z");
  const rows = [
    summary("pinned-old", "2026-01-01T10:00:00.000Z", true),
    summary("early-today-berlin", "2026-12-09T23:30:00.000Z"),
    summary("yesterday", "2026-12-09T08:00:00.000Z"),
    summary("five-days", "2026-12-05T12:00:00.000Z"),
    summary("eight-days", "2026-12-02T12:00:00.000Z"),
    summary("broken", "not a date"),
  ];
  const berlin = groupConversations(rows, now, "Europe/Berlin");
  assert.deepEqual(
    berlin.map((group) => [group.id, group.rows.map((row) => row.id)]),
    [
      ["pinned", ["pinned-old"]],
      ["today", ["early-today-berlin"]],
      ["yesterday", ["yesterday"]],
      ["week", ["five-days"]],
      ["older", ["eight-days", "broken"]],
    ],
  );
  const utc = groupConversations(rows, now, "UTC");
  assert.deepEqual(
    utc.find((group) => group.id === "yesterday")?.rows.map((row) => row.id),
    ["early-today-berlin", "yesterday"],
  );
  const fallback = groupConversations(rows, now, "Not/AZone");
  assert.deepEqual(
    fallback.map((group) => group.id),
    ["pinned", "yesterday", "week", "older"],
  );
});

test("conversation lists keep pinned first, newest next, and merge pages without duplicates", () => {
  const a = summary("a", "2026-12-10T09:00:00.000Z");
  const b = summary("b", "2026-12-10T08:00:00.000Z");
  const pinned = summary("p", "2026-11-01T08:00:00.000Z", true);
  assert.deepEqual(
    [b, a, pinned].sort(compareConversations).map((row) => row.id),
    ["p", "a", "b"],
  );
  const moved = upsertConversation([pinned, a, b], { ...b, updatedAt: "2026-12-10T11:00:00.000Z" });
  assert.deepEqual(
    moved.map((row) => row.id),
    ["p", "b", "a"],
  );
  assert.deepEqual(
    mergeConversationPage([a, b], [b, pinned]).map((row) => row.id),
    ["a", "b", "p"],
  );
});

test("retry and edit keep only the messages before their target", () => {
  const messages: ChatMessage[] = [
    { ...user, id: "u1" },
    { ...finalMessage, id: "a1" },
    { ...user, id: "u2" },
    { ...finalMessage, id: "a2" },
  ];
  assert.deepEqual(userMessageBefore(messages, "a2")?.id, "u2");
  assert.equal(userMessageBefore(messages, "u1"), null);
  assert.deepEqual(
    messagesBefore(messages, "u2").map((message) => message.id),
    ["u1", "a1"],
  );
  assert.deepEqual(
    messagesBefore(messages, "missing").map((message) => message.id),
    ["u1", "a1", "u2", "a2"],
  );
});

const limits = {
  maxAttachments: 3,
  maxAttachmentBytes: 1000,
  acceptedTypes: ["image/png", "application/pdf", "text/markdown"],
  maxMessageChars: 100,
};

test("file checks explain type, size, and count rejections", () => {
  const files = [
    { name: "notes.md", type: "", size: 10 },
    { name: "image.svg", type: "image/svg+xml", size: 10 },
    { name: "big.pdf", type: "application/pdf", size: 1001 },
    { name: "empty.png", type: "image/png", size: 0 },
    { name: "photo.PNG", type: "", size: 500 },
    { name: "third.pdf", type: "application/pdf", size: 1 },
  ];
  const result = checkFiles(files, limits, 1);
  assert.deepEqual(
    result.accepted.map((file) => file.name),
    ["notes.md", "photo.PNG"],
  );
  assert.deepEqual(
    result.rejected.map(({ file, reason }) => [file.name, reason]),
    [
      ["image.svg", "type"],
      ["big.pdf", "size"],
      ["empty.png", "size"],
      ["third.pdf", "count"],
    ],
  );
  assert.equal(fileType("report.pdf", ""), "application/pdf");
  assert.equal(fileType("blob", "IMAGE/PNG"), "image/png");
});

test("problem bodies give a code and never carry the server detail", () => {
  assert.equal(problemCode({ code: "CHAT_BUSY", detail: "busy" }, 409), "CHAT_BUSY");
  assert.equal(problemCode({ detail: "text from the provider" }, 401), "UNAUTHORIZED");
  assert.equal(problemCode(null, 403), "FORBIDDEN");
  assert.equal(problemCode(null, 404), "NOT_FOUND");
  assert.equal(problemCode(null, 413), "PAYLOAD_TOO_LARGE");
  assert.equal(problemCode("<html>bad gateway</html>", 502), "REQUEST_FAILED");
  assert.equal(problemCode({ code: "" }, 500), "REQUEST_FAILED");
});

test("every code a chat client can receive maps to one explained code", () => {
  const received = [
    "UPSTREAM_ERROR",
    "NO_HEALTHY_DEPLOYMENT",
    "BUDGET_EXCEEDED",
    "RATE_LIMIT_EXCEEDED",
    "CONCURRENCY_LIMIT_EXCEEDED",
    "GUARDRAIL_BLOCKED",
    "PII_BLOCKED",
    "CHAT_BUSY",
    "VISION_UNSUPPORTED",
    "VALIDATION",
    "PAYLOAD_TOO_LARGE",
    "NOT_FOUND",
    "FORBIDDEN",
    "UNAUTHORIZED",
    "INTERRUPTED",
    "CONTENT_FILTERED",
    "INCOMPLETE",
    "INTERNAL_ERROR",
    "CONTEXT_LENGTH_EXCEEDED",
    "OFFLINE",
    "REQUEST_FAILED",
  ];
  for (const code of received) assert.equal(sendErrorCode(code), code);
  assert.equal(sendErrorCode("INVALID_PARAMETER"), "VALIDATION");
  assert.equal(sendErrorCode("MODEL_ACCESS_DENIED"), "MODEL_UNAVAILABLE");
  assert.equal(sendErrorCode("SERVER_RESTARTING"), "REQUEST_FAILED");
  assert.equal(sendErrorCode("CLIENT_CLOSED_REQUEST"), "INTERRUPTED");
  assert.equal(sendErrorCode("Unauthorized"), "UNAUTHORIZED");
  assert.equal(sendErrorCode("upstream_error"), "UPSTREAM_ERROR");
  assert.equal(sendErrorCode("insufficient_quota"), "other");
  assert.equal(sendErrorCode("SOMETHING_NEW"), "other");
  assert.equal(sendErrorCode(""), "other");
  assert.equal(sendErrorCode(null), "other");
  assert.deepEqual(chatErrorText("PII_DETECTOR_UNAVAILABLE", "answer"), { code: "other", phase: "answer" });
  assert.deepEqual(chatErrorText("UPSTREAM_ERROR", "send"), { code: "UPSTREAM_ERROR", phase: "send" });
});

test("the model picker distinguishes API and subscription routes with the same label in both languages", () => {
  for (const locale of ["en", "de"] as const) {
    const t = chatTexts(locale);
    const label = "Example 1.0";
    assert.equal(t("model.routed", { route: "api", label }), "API · Example 1.0");
    assert.equal(t("model.routed", { route: "subscription", label }), locale === "de" ? "Abo · Example 1.0" : "Subscription · Example 1.0");
  }
});

test("both languages explain every chat error code in both phases and keep the fallback generic", () => {
  for (const locale of ["en", "de"] as const) {
    const t = chatTexts(locale);
    const seen = new Set<string>();
    for (const code of [...SEND_ERROR_CODES, "other"] as const) {
      for (const phase of ["send", "answer"] as const) {
        const title = t("errors.title", { code, phase });
        const hint = t("errors.hint", { code, phase });
        assert.ok(title.length > 3 && !/[{}]/.test(title), `${locale} title ${code}`);
        assert.ok(hint.length > 10 && !/[{}]/.test(hint), `${locale} hint ${code}`);
        if (phase === "send") seen.add(title);
      }
    }
    assert.equal(seen.size, SEND_ERROR_CODES.length + 1, `${locale} titles differ per code`);
    assert.equal(t("errors.title", chatErrorText("text from the provider", "send")), t("errors.title", { code: "other", phase: "send" }));
    assert.notEqual(t("errors.title", { code: "other", phase: "send" }), t("errors.title", { code: "other", phase: "answer" }));
    assert.ok(t("upload.reason", { reason: "unreadable", limit: 10, megabytes: 20 }).length > 10);
  }
});

test("access, sign-out, and stale setup errors are told apart", () => {
  assert.equal(signedOutError("UNAUTHORIZED"), true);
  assert.equal(signedOutError("FORBIDDEN"), false);
  assert.equal(accessError("FORBIDDEN"), true);
  assert.equal(accessError("MODEL_ACCESS_DENIED"), false);
  assert.equal(accessError("UPSTREAM_ERROR"), false);
  assert.equal(staleSetupError("VALIDATION"), true);
  assert.equal(staleSetupError("MODEL_ACCESS_DENIED"), true);
  assert.equal(staleSetupError("CHAT_BUSY"), false);
  assert.equal(uploadFailure("VALIDATION"), "unreadable");
  assert.equal(uploadFailure("PAYLOAD_TOO_LARGE"), "size");
  assert.equal(uploadFailure("REQUEST_FAILED"), null);
});

test("previews and usable settings follow what the setup still offers", () => {
  assert.equal(previewText({ ...user, parts: [{ type: "text", text: "  a\n\nb  " }] }), "a b");
  assert.equal(previewText({ ...user, parts: [] }), null);
  assert.equal([...(previewText({ ...user, parts: [{ type: "text", text: "x".repeat(400) }] }) ?? "")].length, 160);
  const setup: ChatSetup = {
    defaultModel: "m",
    models: [],
    servers: [
      {
        id: "s1",
        name: "S1",
        description: null,
        icon: null,
        instance: null,
        tools: 2,
        defaultEnabled: true,
        needsSignIn: false,
        kind: "remote",
        instances: [],
      },
      {
        id: "s2",
        name: "S2",
        description: null,
        icon: null,
        instance: null,
        tools: 1,
        defaultEnabled: true,
        needsSignIn: true,
        kind: "remote",
        instances: [],
      },
    ],
    knowledge: [{ id: "k1", name: "K", documents: 3 }],
    imageGeneration: { available: false, model: null },
    limits,
  };
  assert.deepEqual(
    usableSettings({ system: "", serverIds: ["s1", "s2", "gone"], knowledgeIds: ["k1", "k2"], imageGeneration: true, reasoning: "low" }, setup),
    { system: "", serverIds: ["s1"], knowledgeIds: ["k1"], imageGeneration: false, reasoning: "low" },
  );
  const chosen = { system: "", serverIds: ["s1", "s2"], knowledgeIds: ["k1"], imageGeneration: true, reasoning: "off" as const };
  const model = (id: string, tools: boolean | null) => ({
    id,
    route: "api" as const,
    label: id,
    provider: null,
    vision: null,
    tools,
    reasoning: null,
    contextTokens: null,
  });
  const offering = { ...setup, models: [model("plain", false), model("unknown", null), model("able", true)] };
  assert.equal(activeToolCount(chosen, offering), 2);
  assert.equal(activeToolCount(chosen, offering, "able"), 2);
  assert.equal(activeToolCount(chosen, offering, "unknown"), 2);
  assert.equal(activeToolCount(chosen, offering, "plain"), 0);
  assert.equal(activeToolCount(chosen, offering, "gone"), 2);
});

function upload(key: string, status: PendingUpload["status"] = "ready"): PendingUpload {
  return { key, attachment: { ...attachment, id: `att-${key}`, name: `${key}.png` }, status, progress: 1, preview: null };
}

function conversation(id: string, messages: ChatMessage[], extra: Partial<ChatConversation> = {}): ChatConversation {
  return {
    ...summary(id, "2026-12-10T09:00:00.000Z"),
    settings: { system: "", serverIds: [], knowledgeIds: [], imageGeneration: false, reasoning: "off" },
    running: false,
    messages,
    ...extra,
  };
}

test("a refused send gives the text and attachments back without losing what was typed since", () => {
  const sent: ChatDraft = { text: "first try", uploads: [upload("a"), upload("b", "failed")] };
  assert.equal(draftEmpty(undefined), true);
  assert.equal(draftEmpty(EMPTY_DRAFT), true);
  assert.equal(draftEmpty({ text: "", uploads: [upload("a")] }), false);
  assert.equal(mergeDrafts(sent, undefined), sent);
  assert.equal(mergeDrafts(sent, EMPTY_DRAFT), sent);
  const merged = mergeDrafts(sent, { text: "typed meanwhile", uploads: [upload("c"), upload("a")] });
  assert.equal(merged.text, "first try\ntyped meanwhile");
  assert.deepEqual(
    merged.uploads.map((item) => item.key),
    ["a", "b", "c"],
  );
  assert.equal(mergeDrafts({ text: "", uploads: [upload("a")] }, { text: "typed", uploads: [] }).text, "typed");
});

test("an upload keeps reporting to its draft after the draft moved to another conversation", () => {
  const drafts = { "": EMPTY_DRAFT, "conv-1": { text: "moved", uploads: [upload("a", "uploading"), upload("b")] } };
  const done = withUpload(drafts, "a", { status: "ready", progress: 1 });
  assert.equal(done["conv-1"].uploads[0].status, "ready");
  assert.equal(done["conv-1"].uploads[1], drafts["conv-1"].uploads[1]);
  assert.equal(done[""], drafts[""]);
  assert.equal(withUpload(drafts, "removed", { status: "failed" }), drafts);
});

test("a send with an unknown outcome counts as stored only when the server shows it", () => {
  const stored: ChatMessage[] = [
    { ...user, id: "u1" },
    { ...finalMessage, id: "a1" },
  ];
  const mine: ChatMessage = {
    ...user,
    id: "u2",
    parts: [
      { type: "file", attachment },
      { type: "text", text: "second question" },
    ],
  };
  const answer: ChatMessage = { ...finalMessage, id: "a2", finish: "stopped" };
  const plain = { text: "second question", attachmentIds: ["att-1"] };
  assert.equal(sendLanded(stored, stored, plain), false);
  assert.equal(sendLanded(stored, [...stored, mine, answer], plain), true);
  assert.equal(sendLanded(stored, [...stored, { ...mine, parts: [{ type: "text", text: "from another tab" }] }, answer], plain), false);
  assert.equal(sendLanded(stored, [...stored, { ...mine, parts: [{ type: "text", text: "second question" }] }, answer], plain), false);
  assert.equal(sendLanded([], [{ ...user, id: "u9", parts: [{ type: "text", text: "hello" }] }], { text: "hello", attachmentIds: [] }), true);

  const retry = { text: "", attachmentIds: [], retryOf: "a1" };
  assert.equal(sendLanded(stored, stored, retry), false);
  assert.equal(sendLanded(stored, [stored[0], { ...finalMessage, id: "a1-new" }], retry), true);
  assert.equal(sendLanded(stored, [], { ...retry, retryOf: "never-there" }), false);

  const edit = { text: "edited", attachmentIds: [], editOf: "u1" };
  assert.equal(sendLanded(stored, stored, edit), false);
  const edited: ChatMessage = { ...user, id: "u1", parts: [{ type: "text", text: "edited" }] };
  assert.equal(sendLanded(stored, [edited, { ...finalMessage, id: "a1-new" }], edit), true);
  assert.equal(sendLanded(stored, [edited, stored[1]], edit), false);
  assert.equal(sendLanded(stored, [edited], edit), false);
});

test("reloading a conversation keeps unchanged message objects so the thread does not redraw", () => {
  const current: ChatMessage[] = [
    { ...user, id: "u1" },
    { ...finalMessage, id: "a1" },
  ];
  const same = structuredClone(current);
  assert.equal(reuseMessages(current, same), current);
  assert.equal(reuseMessages(undefined, same), same);
  const changed = [same[0], { ...same[1], finish: "stopped" as const }, { ...user, id: "u2" }];
  const merged = reuseMessages(current, changed);
  assert.equal(merged[0], current[0]);
  assert.notEqual(merged[1], current[1]);
  assert.equal(merged[1].finish, "stopped");
  assert.equal(merged.length, 3);
  assert.equal(reuseMessages(current, [same[0]]).length, 1);

  const loaded = conversation("c1", same, { title: "Renamed" });
  const kept = withConversation(conversation("c1", current), loaded);
  assert.equal(kept.messages, current);
  assert.equal(kept.title, "Renamed");
  const patched = withConversation(conversation("c1", current), { ...loaded, messages: undefined });
  assert.equal(patched.messages, current);
  assert.deepEqual(withConversation(undefined, { ...loaded, messages: undefined }).messages, []);
});

test("a late title is waited for only after an answer that can get one", () => {
  const done: ChatMessage[] = [
    { ...user, id: "u1" },
    { ...finalMessage, id: "a1" },
  ];
  assert.equal(titlePending(conversation("c1", done, { title: "" })), true);
  assert.equal(titlePending(conversation("c1", done, { title: "Named" })), false);
  assert.equal(titlePending(conversation("c1", done, { title: "", running: true })), false);
  assert.equal(titlePending(conversation("c1", [done[0], { ...finalMessage, finish: "stopped" }], { title: "" })), false);
  assert.equal(titlePending(conversation("c1", [done[0], { ...finalMessage, finish: "error" }], { title: "" })), false);
  assert.equal(titlePending(conversation("c1", [], { title: "" })), false);
  assert.equal(openAnswerId([done[0], { ...finalMessage, id: "open", finish: null }]), "open");
  assert.equal(openAnswerId(done), null);
  assert.equal(openAnswerId([done[0]]), null);
  assert.equal(openAnswerId([]), null);
});

test("refreshing the first page updates rows, keeps later pages, and drops rows deleted elsewhere", () => {
  const row = (id: string, hour: number, extra: Partial<ChatConversationSummary> = {}) => ({
    ...summary(id, `2026-12-10T${String(hour).padStart(2, "0")}:00:00.000Z`),
    title: id,
    ...extra,
  });
  const current = { rows: [row("a", 12), row("gone", 11), row("b", 10), row("old", 2)], nextCursor: "after-old" };
  const fresh = { rows: [row("new", 13), row("a", 12, { title: "A renamed" }), row("b", 10)], nextCursor: "after-b" };
  const merged = refreshConversationPage(current, fresh, new Set());
  assert.deepEqual(
    merged.rows.map((item) => item.id),
    ["new", "a", "b", "old"],
  );
  assert.equal(merged.rows[1].title, "A renamed");
  assert.equal(merged.nextCursor, "after-old");
  assert.deepEqual(
    refreshConversationPage(current, fresh, new Set(["gone"])).rows.map((item) => item.id),
    ["new", "a", "gone", "b", "old"],
  );
  const whole = refreshConversationPage(current, { rows: [row("a", 12)], nextCursor: null }, new Set());
  assert.deepEqual(
    whole.rows.map((item) => item.id),
    ["a"],
  );
  assert.equal(whole.nextCursor, null);
  const firstOnly = refreshConversationPage({ rows: [row("a", 12)], nextCursor: "after-a" }, fresh, new Set());
  assert.equal(firstOnly.nextCursor, "after-b");
});

test("empty untitled conversations stay out of the list unless they are open or running", () => {
  const rows = [
    { ...summary("answered", "2026-12-10T09:00:00.000Z"), messageCount: 2 },
    { ...summary("titled", "2026-12-10T08:00:00.000Z"), title: "Plan", messageCount: 0 },
    { ...summary("orphan", "2026-12-10T07:00:00.000Z"), title: "", messageCount: 0 },
    { ...summary("starting", "2026-12-10T06:00:00.000Z"), title: "", messageCount: 0 },
  ];
  assert.deepEqual(
    shownConversations(rows, null, new Set(["starting"])).map((item) => item.id),
    ["answered", "titled", "starting"],
  );
  assert.deepEqual(
    shownConversations(rows, "orphan", new Set()).map((item) => item.id),
    ["answered", "titled", "orphan"],
  );
});

test("a busy conversation is retried a few times, then reported", () => {
  const delays = [0, 1, 2, 3, 4].map(busyRetryDelay);
  const waits = delays.filter((delay): delay is number => delay !== null);
  assert.ok(waits.length >= 2 && waits.length <= 4);
  assert.equal(delays[waits.length], null);
  assert.ok(waits.reduce((sum, delay) => sum + delay, 0) <= 3000);
  assert.deepEqual(
    [...waits].sort((a, b) => a - b),
    waits,
  );
});

test("drafts survive a session end only for the same person and only for an hour", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");
  const drafts = {
    "": { text: "new chat text", uploads: [upload("a")] },
    "conv-1": { text: "reply", uploads: [] },
    "conv-2": { text: "  ", uploads: [] },
  };
  const stash = stashDrafts("person-a", drafts, now);
  assert.ok(stash);
  assert.equal(stash.includes("att-a"), false);
  assert.deepEqual(stashedDrafts(stash, "person-a", now + 60_000), {
    "": { text: "new chat text", uploads: [] },
    "conv-1": { text: "reply", uploads: [] },
  });
  assert.deepEqual(stashedDrafts(stash, "person-b", now + 60_000), {});
  assert.deepEqual(stashedDrafts(stash, "person-a", now + 3_600_001), {});
  assert.deepEqual(stashedDrafts(stash, "person-a", now - 1), {});
  assert.deepEqual(stashedDrafts("{not json", "person-a", now), {});
  assert.deepEqual(stashedDrafts(JSON.stringify({ owner: "person-a", at: now, texts: { a: 5, b: "" } }), "person-a", now), {});
  assert.deepEqual(stashedDrafts(null, "person-a", now), {});
  assert.equal(stashDrafts("person-a", { "": EMPTY_DRAFT }, now), null);
  assert.equal(stashDrafts("", drafts, now), null);
});
