import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  clipLiveOutput,
  LIVE_ENTRY_CHARS,
  LIVE_MAX_CHARS,
  LIVE_MAX_ENTRIES,
  liveOutputFromResponse,
  textTail,
} from "@/lib/gateway/request-logs/live-output";
import type { TranscriptEntry } from "@/types/logs";

function text(body: string, index = 0): TranscriptEntry {
  return { role: "assistant", kind: "text", text: body, name: `n${index}` };
}

test("clipLiveOutput keeps the newest end of each entry and drops older entries", () => {
  const exact = clipLiveOutput([text("x".repeat(LIVE_ENTRY_CHARS))]);
  assert.equal(exact.clipped, false);
  assert.equal(exact.entries[0]?.text.length, LIVE_ENTRY_CHARS);

  const long = clipLiveOutput([text(`start${"x".repeat(LIVE_ENTRY_CHARS)}NEWEST`)]);
  assert.equal(long.clipped, true);
  assert.match(long.entries[0]?.text ?? "", /^…x+NEWEST$/);
  assert.equal(long.entries[0]?.text.length, LIVE_ENTRY_CHARS + 1);

  const many = Array.from({ length: LIVE_MAX_ENTRIES + 1 }, (_, index) => text(String(index), index));
  const dropped = clipLiveOutput(many);
  assert.equal(dropped.clipped, true);
  assert.equal(dropped.entries.length, LIVE_MAX_ENTRIES);
  assert.equal(dropped.entries[0]?.text, "1");
  assert.equal(dropped.entries.at(-1)?.text, String(LIVE_MAX_ENTRIES));

  const heavy = Array.from({ length: LIVE_MAX_ENTRIES }, (_, index) => text("y".repeat(LIVE_ENTRY_CHARS), index));
  const budget = clipLiveOutput(heavy);
  assert.equal(budget.clipped, true);
  assert.ok(budget.entries.reduce((sum, entry) => sum + entry.text.length, 0) <= LIVE_MAX_CHARS);
  assert.equal(budget.entries.at(-1)?.name, `n${LIVE_MAX_ENTRIES - 1}`);
});

test("textTail never starts inside a surrogate pair", () => {
  assert.equal(textTail("abc", 3), "abc");
  assert.equal(textTail("abcdef", 2), "…ef");
  assert.equal(textTail("a😀b", 2), "…b");
});

test("liveOutputFromResponse reads chat text, tool calls, and call ids", () => {
  const chat = liveOutputFromResponse({
    choices: [
      {
        message: {
          role: "assistant",
          content: "VISIBLE_REPLY_ALPHA",
          tool_calls: [{ id: "call_live", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }],
        },
      },
    ],
  });
  assert.equal(chat.clipped, false);
  assert.deepEqual(chat.entries, [
    { role: "assistant", kind: "text", text: "VISIBLE_REPLY_ALPHA" },
    { role: "assistant", kind: "tool_call", name: "lookup", text: "{\"q\":1}", callId: "call_live" },
  ]);

  const anthropic = liveOutputFromResponse({
    type: "message",
    role: "assistant",
    content: [
      { type: "thinking", thinking: "plan" },
      { type: "tool_use", id: "toolu_1", name: "get", input: { x: 1 } },
    ],
  });
  assert.equal(anthropic.entries[0]?.kind, "reasoning");
  assert.equal(anthropic.entries[1]?.callId, "toolu_1");
  assert.equal(anthropic.entries[1]?.name, "get");

  const responses = liveOutputFromResponse({
    output: [{ type: "function_call", call_id: "call_9", name: "f", arguments: "{}" }],
  });
  assert.deepEqual(responses.entries, [
    { role: "assistant", kind: "tool_call", name: "f", text: "{}", callId: "call_9" },
  ]);
  assert.deepEqual(liveOutputFromResponse({ choices: [{ message: { content: "" } }] }), { entries: [], clipped: false });
});
