import assert from "node:assert/strict";
import test from "node:test";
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
  checkFiles,
  compareConversations,
  fileType,
  groupConversations,
  messagesBefore,
  mergeConversationPage,
  plainPreview,
  previewText,
  problemOf,
  sendErrorCode,
  shownUpdate,
  upsertConversation,
  usableSettings,
  userMessageBefore,
} from "@/app/(app)/chat/_components/chat-view";
import type { ChatConversationSummary, ChatMessage, ChatSetup, ChatStreamEvent } from "@/types/chat";

const encoder = new TextEncoder();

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
    arguments: "{\"prompt\":\"a cat\"}",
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
    "event: text.delta\r\ndata: {\"text\":\r\ndata: \"a\"}\r\n\r\n" +
    "event: title\rdata: {\"title\": \"T\"}\r\r" +
    ":comment only\n\n" +
    "event: text.delta\ndata: not json\n\n" +
    "event: text.delta\ndata: [1, 2]\n\n" +
    "data: {\"text\": \"no event name\"}\n\n" +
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
      arguments: "{\"prompt\":\"a cat\"}",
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
  assert.deepEqual(runMessages(EMPTY_RUN, null).map((message) => message.id), []);
});

test("rail previews drop markdown syntax but keep the words", () => {
  assert.equal(plainPreview("Ich habe **readme.md** gelesen"), "Ich habe readme.md gelesen");
  assert.equal(plainPreview("Laut Produkthandbuch gilt: - Reisekosten für Bahnfahrten"), "Laut Produkthandbuch gilt: Reisekosten für Bahnfahrten");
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
  assert.deepEqual(utc.find((group) => group.id === "yesterday")?.rows.map((row) => row.id), ["early-today-berlin", "yesterday"]);
  const fallback = groupConversations(rows, now, "Not/AZone");
  assert.deepEqual(fallback.map((group) => group.id), ["pinned", "yesterday", "week", "older"]);
});

test("conversation lists keep pinned first, newest next, and merge pages without duplicates", () => {
  const a = summary("a", "2026-12-10T09:00:00.000Z");
  const b = summary("b", "2026-12-10T08:00:00.000Z");
  const pinned = summary("p", "2026-11-01T08:00:00.000Z", true);
  assert.deepEqual([b, a, pinned].sort(compareConversations).map((row) => row.id), ["p", "a", "b"]);
  const moved = upsertConversation([pinned, a, b], { ...b, updatedAt: "2026-12-10T11:00:00.000Z" });
  assert.deepEqual(moved.map((row) => row.id), ["p", "b", "a"]);
  assert.deepEqual(mergeConversationPage([a, b], [b, pinned]).map((row) => row.id), ["a", "b", "p"]);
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
  assert.deepEqual(messagesBefore(messages, "u2").map((message) => message.id), ["u1", "a1"]);
  assert.deepEqual(messagesBefore(messages, "missing").map((message) => message.id), ["u1", "a1", "u2", "a2"]);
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
  assert.deepEqual(result.accepted.map((file) => file.name), ["notes.md", "photo.PNG"]);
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

test("problem bodies and send errors map to the codes the chat explains", () => {
  assert.deepEqual(problemOf({ code: "CHAT_BUSY", detail: "busy" }, 409), { code: "CHAT_BUSY", detail: "busy" });
  assert.deepEqual(problemOf(null, 413), { code: "PAYLOAD_TOO_LARGE", detail: "" });
  assert.deepEqual(problemOf("oops", 500), { code: "REQUEST_FAILED", detail: "" });
  assert.equal(sendErrorCode("VISION_UNSUPPORTED"), "VISION_UNSUPPORTED");
  assert.equal(sendErrorCode("CONCURRENCY_LIMIT_EXCEEDED"), "RATE_LIMIT_EXCEEDED");
  assert.equal(sendErrorCode("UPSTREAM_ERROR"), "other");
});

test("previews and usable settings follow what the setup still offers", () => {
  assert.equal(previewText({ ...user, parts: [{ type: "text", text: "  a\n\nb  " }] }), "a b");
  assert.equal(previewText({ ...user, parts: [] }), null);
  assert.equal([...(previewText({ ...user, parts: [{ type: "text", text: "x".repeat(400) }] }) ?? "")].length, 160);
  const setup: ChatSetup = {
    defaultModel: "m",
    models: [],
    servers: [
      { id: "s1", name: "S1", description: null, icon: null, instance: null, tools: 2, defaultEnabled: true, needsSignIn: false, kind: "remote", instances: [] },
      { id: "s2", name: "S2", description: null, icon: null, instance: null, tools: 1, defaultEnabled: true, needsSignIn: true, kind: "remote", instances: [] },
    ],
    knowledge: [{ id: "k1", name: "K", documents: 3 }],
    imageGeneration: { available: false, model: null },
    limits,
  };
  assert.deepEqual(
    usableSettings(
      { system: "", serverIds: ["s1", "s2", "gone"], knowledgeIds: ["k1", "k2"], imageGeneration: true, reasoning: "low" },
      setup,
    ),
    { system: "", serverIds: ["s1"], knowledgeIds: ["k1"], imageGeneration: false, reasoning: "low" },
  );
});
