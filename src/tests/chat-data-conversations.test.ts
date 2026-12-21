import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  conversationRunning,
  conversationView,
  decodeConversationCursor,
  encodeConversationCursor,
} from "@/lib/chat/conversations";
import { ApiProblem } from "@/lib/http/problem";
import type { Row } from "@/lib/db/types";

function conversationRow(patch: Partial<Row<"ChatConversation">> = {}): Row<"ChatConversation"> {
  return {
    id: "c1",
    userId: "u1",
    title: "",
    titleSource: "none",
    model: "gpt-test",
    pinned: false,
    settings: { system: "Be brief.", serverIds: ["s1"], reasoning: "nope" },
    preview: "Hello",
    messageCount: 2,
    runId: "",
    runLeaseUntil: null,
    createdAt: new Date("2026-12-09T10:00:00.000Z"),
    updatedAt: new Date("2026-12-09T11:00:00.000Z"),
    ...patch,
  } as Row<"ChatConversation">;
}

function rejectsCursor(value: string) {
  assert.throws(
    () => decodeConversationCursor(value),
    (err: unknown) => err instanceof ApiProblem && err.code === "VALIDATION" && err.options.errors?.[0]?.parameter === "cursor",
    value,
  );
}

test("the conversation cursor round-trips the sort key and refuses anything else", () => {
  const key = { pinned: true, updatedAt: new Date("2026-12-09T11:22:33.456Z"), id: "ckabc123" };
  const cursor = encodeConversationCursor(key);
  assert.match(cursor, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeConversationCursor(cursor), key);
  assert.deepEqual(decodeConversationCursor(encodeConversationCursor({ ...key, pinned: false })), { ...key, pinned: false });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  rejectsCursor("not a cursor");
  rejectsCursor(Buffer.from("plain", "utf8").toString("base64url"));
  rejectsCursor(encode({ pinned: 1 }));
  rejectsCursor(encode([2, "2026-12-09T11:22:33.456Z", "id"]));
  rejectsCursor(encode([1, "yesterday", "id"]));
  rejectsCursor(encode([1, "2026-12-09T11:22:33.456Z", ""]));
  rejectsCursor(encode([1, "2026-12-09T11:22:33.456Z", "x".repeat(500)]));
  rejectsCursor(encode([1, "2026-12-09T11:22:33.456Z", 5]));
});

test("a conversation runs only while its lease is live", () => {
  const now = new Date("2026-12-09T12:00:00.000Z");
  assert.equal(conversationRunning({ runId: "", runLeaseUntil: null }, now), false);
  assert.equal(conversationRunning({ runId: "r1", runLeaseUntil: null }, now), false);
  assert.equal(conversationRunning({ runId: "r1", runLeaseUntil: new Date(now.getTime() + 1000) }, now), true);
  assert.equal(conversationRunning({ runId: "r1", runLeaseUntil: now }, now), false);
  assert.equal(conversationRunning({ runId: "", runLeaseUntil: new Date(now.getTime() + 1000) }, now), false);
});

test("the conversation view resolves settings, reports running, and has no messages key", () => {
  const now = new Date("2026-12-09T12:00:00.000Z");
  const view = conversationView(conversationRow({ runId: "r1", runLeaseUntil: new Date(now.getTime() + 5000) }), now);
  assert.deepEqual(view, {
    id: "c1",
    title: "",
    model: "gpt-test",
    pinned: false,
    preview: "Hello",
    messageCount: 2,
    createdAt: "2026-12-09T10:00:00.000Z",
    updatedAt: "2026-12-09T11:00:00.000Z",
    settings: { system: "Be brief.", serverIds: ["s1"], knowledgeIds: [], imageGeneration: false, reasoning: "off" },
    running: true,
  });
  assert.equal("messages" in view, false);
  assert.equal("userId" in view, false);
  assert.equal("runId" in view, false);
});
