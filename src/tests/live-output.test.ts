import assert from "node:assert/strict";
import test from "node:test";
import { clipLiveOutput, LIVE_ENTRY_CHARS, LIVE_MAX_ENTRIES, liveOutputFromResponse } from "@/lib/gateway/request-logs/live-output";
import type { TranscriptEntry } from "@/types/logs";

function text(body: string, index = 0): TranscriptEntry {
  return { role: "assistant", kind: "text", text: body, name: `n${index}` };
}

test("clipLiveOutput caps each entry like a stored transcript and drops overflow", () => {
  const exact = clipLiveOutput([text("x".repeat(LIVE_ENTRY_CHARS))]);
  assert.equal(exact.clipped, false);
  assert.equal(exact.entries[0]?.text.length, LIVE_ENTRY_CHARS);

  const long = clipLiveOutput([text(`${"x".repeat(LIVE_ENTRY_CHARS)}extra`)]);
  assert.equal(long.clipped, true);
  assert.match(long.entries[0]?.text ?? "", /… \[\+5 chars\]$/);
  assert.ok((long.entries[0]?.text.length ?? 0) < LIVE_ENTRY_CHARS + 20);

  const many = Array.from({ length: LIVE_MAX_ENTRIES + 1 }, (_, index) => text(String(index), index));
  const dropped = clipLiveOutput(many);
  assert.equal(dropped.clipped, true);
  assert.equal(dropped.entries.length, LIVE_MAX_ENTRIES);
  assert.equal(dropped.entries[0]?.text, "1");
  assert.equal(dropped.entries.at(-1)?.text, String(LIVE_MAX_ENTRIES));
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
