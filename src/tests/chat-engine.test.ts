import assert from "node:assert/strict";
import { test } from "bun:test";
import sharp from "sharp";
import { CHAT_DISPLAY_BYTES, CHAT_ENDPOINT } from "@/lib/chat/constants";
import { CHAT_ERRORS } from "@/lib/chat/error-codes";
import {
  answerReserve,
  assistantMessages,
  buildMessages,
  CHAT_IMAGE_MAX_PX,
  documentBlock,
  imageNote,
  messageTokens,
  recentImageIds,
  userMessage,
  type HistoryTurn,
} from "@/lib/chat/history";
import { chatModelCapabilities } from "@/lib/chat/model-capabilities";
import { modelImage } from "@/lib/chat/request";
import {
  CHAT_PING,
  chatLoopSink,
  chatSse,
  HUB_FAIL,
  HUB_TOOL_END,
  HUB_TOOL_START,
  parsePipeBlock,
  pipeBlocks,
  type ChatSinkFailure,
  type ChatSinkState,
} from "@/lib/chat/stream";
import { cleanTitle, fallbackTitle } from "@/lib/chat/title";
import { CHAT_SNIPPET_CHARS, chatUsageOf, ChatTurnBuilder, sealTranscript, withPartialAnswer } from "@/lib/chat/turn";
import { summarizeTurn } from "@/lib/chat/usage";
import { CHAT_IMAGE_NOTE, chatExecutor, imageServerOf, listedTools, selectedServers } from "@/lib/chat/toolset";
import { mediaSpec, mediaToolSpecs } from "@/lib/mcp/media";
import { serverRecord } from "@/lib/mcp/toolset";
import { isConversationEndpoint } from "@/lib/gateway/safety/pii-instruction";
import { FILE_SEARCH_BOUND } from "@/lib/rag/file-search-tool";
import type { ChatAttachment, ChatStreamEvent } from "@/types/chat";
import type { JsonMap } from "@/types/gateway";
import type { McpBoundTool, McpCallRecord } from "@/types/mcp";

function clock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

function delta(fields: JsonMap, finish: string | null = null): JsonMap {
  return { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: fields, finish_reason: finish }] };
}

function names(events: ChatStreamEvent[]): string[] {
  return events.map((event) => event.event);
}

test("capabilities come from well-known model families and stay unknown otherwise", () => {
  assert.deepEqual(chatModelCapabilities(["gpt-4o-mini"]), { vision: true, tools: true, reasoning: false });
  assert.deepEqual(chatModelCapabilities(["claude-sonnet-4-6"]), { vision: true, tools: true, reasoning: true });
  assert.deepEqual(chatModelCapabilities(["us.anthropic.claude-3-5-sonnet-20241022-v2:0"]), { vision: true, tools: true, reasoning: false });
  assert.deepEqual(chatModelCapabilities(["o3-mini"]), { vision: false, tools: true, reasoning: true });
  assert.deepEqual(chatModelCapabilities(["openai/o1"]), { vision: true, tools: true, reasoning: true });
  assert.deepEqual(chatModelCapabilities(["deepseek-reasoner"]), { vision: false, tools: null, reasoning: true });
  assert.deepEqual(chatModelCapabilities(["gemini-2.5-pro"]), { vision: true, tools: true, reasoning: true });
  assert.deepEqual(chatModelCapabilities(["gemini-2.0-flash"]), { vision: true, tools: true, reasoning: false });
  assert.deepEqual(chatModelCapabilities(["my-team-model"]), { vision: null, tools: null, reasoning: null });
  assert.deepEqual(chatModelCapabilities(["gpt-3.5-turbo"]), { vision: false, tools: true, reasoning: false });
  assert.deepEqual(chatModelCapabilities(["Qwen2.5-VL-72B"]), { vision: true, tools: true, reasoning: null });
  assert.deepEqual(chatModelCapabilities(["fast", "gpt-4o", ""]), { vision: true, tools: true, reasoning: false });
  assert.deepEqual(chatModelCapabilities(["gpt-4o", "deepseek-chat"]), { vision: null, tools: true, reasoning: false });
  assert.deepEqual(chatModelCapabilities([]), { vision: null, tools: null, reasoning: null });
});

test("chat events encode as named server-sent events and the chat endpoint gets the PII instruction", () => {
  assert.equal(chatSse({ event: "text.delta", data: { text: "Hi\nthere" } }), 'event: text.delta\ndata: {"text":"Hi\\nthere"}\n\n');
  assert.equal(CHAT_PING, ": ping\n\n");
  assert.ok(isConversationEndpoint(CHAT_ENDPOINT));
  assert.deepEqual(parsePipeBlock('event: x\r\ndata: {"a":1}'), { event: "x", data: { a: 1 } });
  assert.equal(parsePipeBlock(": keep-alive"), null);
  assert.equal(parsePipeBlock("data: [DONE]"), null);
});

test("pipe blocks survive arbitrary chunk boundaries", async () => {
  const text = `data: ${JSON.stringify(delta({ content: "é" }))}\n\n: keep-alive\n\nevent: ${HUB_FAIL}\ndata: {"message":"x"}\n\ndata: [DONE]\n\n`;
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += 3) controller.enqueue(bytes.slice(at, at + 3));
      controller.close();
    },
  });
  const blocks = [];
  for await (const block of pipeBlocks(stream.getReader())) blocks.push(block);
  assert.deepEqual(
    blocks.map((block) => block.event || "chunk"),
    ["chunk", HUB_FAIL],
  );
  assert.equal(((blocks[0]!.data.choices as JsonMap[])[0]!.delta as JsonMap).content as string, "é");
});

const weather: McpBoundTool = {
  name: "hub__weather__forecast",
  serverId: "srv-weather",
  serverName: "Weather",
  tool: { name: "forecast", title: "Forecast", description: "", inputSchema: { type: "object" } },
};

function record(bound: McpBoundTool, outcome: McpCallRecord["outcome"], args = "{}"): McpCallRecord {
  return { call: { id: "call_1", name: bound.name, arguments: args }, bound, outcome, content: outcome.text };
}

test("the loop sink forwards chunks, tool events, failures, the tool limit, and the transcript", async () => {
  const state: ChatSinkState = { toolLimit: false, transcript: null };
  let done = 0;
  const failures: ChatSinkFailure[] = [];
  const sink = chatLoopSink({
    label: (bound) => ({ server: bound.serverId, serverName: bound.serverName, tool: bound.tool.name, title: bound.tool.title }),
    imageTool: () => false,
    state,
    onDone: () => (done += 1),
    failureCode: (failure) => {
      failures.push(failure);
      return failure.cause === undefined ? "UPSTREAM_ERROR" : "GUARDRAIL_BLOCKED";
    },
  });
  assert.deepEqual(sink.start(), []);
  assert.deepEqual(sink.chunk({ id: "c", choices: [] }), []);
  assert.equal(sink.chunk({ id: "c", choices: [], usage: { total_tokens: 3 } }).length, 1);
  const started = sink.toolStart({ id: "call_1", name: weather.name, arguments: '{"city":"Bern"}' }, weather);
  assert.equal(started.index, 0);
  assert.deepEqual(parsePipeBlock(started.events[0]!.trim()), {
    event: HUB_TOOL_START,
    data: {
      index: 0,
      callId: "call_1",
      server: "srv-weather",
      serverName: "Weather",
      tool: "forecast",
      title: "Forecast",
      arguments: '{"city":"Bern"}',
    },
  });
  const ended = parsePipeBlock(sink.toolEnd(0, record(weather, { text: "Sunny", isError: false }))[0]!.trim());
  assert.deepEqual(ended, { event: HUB_TOOL_END, data: { index: 0, status: "ok", output: "Sunny" } });
  const search = record(FILE_SEARCH_BOUND, {
    text: "<result>",
    isError: false,
    item: { results: [{ file_id: "f1", filename: "travel.md", score: 0.9, text: "Train tickets", attributes: {} }] },
  });
  assert.deepEqual(parsePipeBlock(sink.toolEnd(1, search)[0]!.trim())?.data.results, [
    { file_id: "f1", filename: "travel.md", text: "Train tickets" },
  ]);
  const cause = new Error("blocked");
  assert.deepEqual(parsePipeBlock(sink.fail("an upstream text with sk-secret", "guardrail_blocked", cause)[0]!.trim()), {
    event: HUB_FAIL,
    data: { code: "GUARDRAIL_BLOCKED" },
  });
  const relayed = sink.fail("Incorrect API key provided: sk-live-1234", "invalid_api_key");
  assert.deepEqual(parsePipeBlock(relayed[0]!.trim()), { event: HUB_FAIL, data: { code: "UPSTREAM_ERROR" } });
  assert.doesNotMatch(relayed.join(""), /sk-live|Incorrect/);
  assert.deepEqual(failures, [
    { message: "an upstream text with sk-secret", code: "guardrail_blocked", cause },
    { message: "Incorrect API key provided: sk-live-1234", code: "invalid_api_key", cause: undefined },
  ]);
  assert.deepEqual(sink.finish({ toolLimit: true }), []);
  assert.equal(state.toolLimit, true);
  await sink.done([{ role: "assistant", content: "ok" }]);
  assert.deepEqual(state.transcript, [{ role: "assistant", content: "ok" }]);
  assert.equal(done, 1);
});

test("the turn builder splits text around tools and measures reasoning runs", () => {
  const time = clock();
  const turn = new ChatTurnBuilder(time.now);
  assert.deepEqual(names(turn.chunk(delta({ role: "assistant", reasoning_content: "Let me " }))), ["reasoning.delta"]);
  time.advance(400);
  turn.chunk(delta({ reasoning: "think." }));
  time.advance(100);
  assert.deepEqual(names(turn.chunk(delta({ content: "Checking " }))), ["text.delta"]);
  turn.chunk(delta({ content: "the weather." }));
  time.advance(50);
  const start = turn.take({
    event: HUB_TOOL_START,
    data: { index: 0, callId: "call_0", server: "s", serverName: "Weather", tool: "forecast", title: "", arguments: '{"city":"Bern"}' },
  });
  assert.deepEqual(start.events, [
    {
      event: "tool.start",
      data: { callId: "call_0", server: "s", serverName: "Weather", tool: "forecast", title: "forecast", arguments: '{"city":"Bern"}' },
    },
  ]);
  assert.equal(turn.running, true);
  time.advance(250);
  const end = turn.take({ event: HUB_TOOL_END, data: { index: 0, status: "ok", output: "Sunny" } });
  assert.deepEqual(end.events, [{ event: "tool.end", data: { callId: "call_0", status: "ok", output: "Sunny", durationMs: 250 } }]);
  turn.take({ event: HUB_TOOL_START, data: { index: 1, callId: "call_0", tool: "forecast", arguments: "{}" } });
  turn.take({ event: HUB_TOOL_END, data: { index: 1, status: "error", output: "[tool error] down" } });
  assert.equal(turn.modelRounds, 1);
  turn.chunk(delta({ content: "It is sunny." }));
  assert.equal(turn.modelRounds, 2);
  turn.chunk(delta({}, "stop"));
  turn.chunk({
    id: "c1",
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 2 } },
  });
  turn.close(false);
  assert.deepEqual(
    turn.parts.map((part) => part.type),
    ["reasoning", "text", "tool", "tool", "text"],
  );
  assert.deepEqual(turn.parts[0], { type: "reasoning", text: "Let me think.", durationMs: 500 });
  assert.deepEqual(turn.parts[1], { type: "text", text: "Checking the weather." });
  const calls = turn.parts.flatMap((part) => (part.type === "tool" ? [part.callId] : []));
  assert.deepEqual(calls, ["call_0", "call_0_1"]);
  assert.deepEqual(turn.outcome({ stopped: false, toolLimit: false }), { finish: "stop", error: null });
  assert.deepEqual(turn.outcome({ stopped: false, toolLimit: true }), { finish: "tool_limit", error: null });
  assert.deepEqual(turn.outcome({ stopped: true, toolLimit: false }), { finish: "stopped", error: null });
  assert.equal(turn.partialText, "It is sunny.");
  assert.deepEqual(chatUsageOf(turn.usage, { costUsd: 0.25, durationMs: 900 }), {
    prompt: 10,
    completion: 5,
    total: 15,
    cached: null,
    reasoning: 2,
    costUsd: 0.25,
    durationMs: 900,
  });
});

test("tool arguments and outputs are cut for display on a character boundary", () => {
  const turn = new ChatTurnBuilder();
  const long = "ü".repeat(CHAT_DISPLAY_BYTES);
  const [start] = turn.toolStart({ index: 0, callId: "c", arguments: long });
  const shown = (start!.data as { arguments: string }).arguments;
  assert.ok(Buffer.byteLength(shown, "utf8") <= CHAT_DISPLAY_BYTES);
  assert.ok(shown.endsWith("…"));
  assert.ok(!shown.includes("�"));
  const end = turn.toolEnd({ index: 0, status: "ok", output: "x".repeat(CHAT_DISPLAY_BYTES * 3) });
  const output = (end.events[0]!.data as { output: string }).output;
  assert.ok(Buffer.byteLength(output, "utf8") <= CHAT_DISPLAY_BYTES);
});

test("search results become numbered citations and generated images become image parts", () => {
  const turn = new ChatTurnBuilder();
  turn.take({
    event: HUB_TOOL_START,
    data: { index: 0, callId: "s1", server: "knowledge", serverName: "Travel", tool: "file_search", arguments: '{"queries":["train"]}' },
  });
  const end = turn.take({
    event: HUB_TOOL_END,
    data: {
      index: 0,
      status: "ok",
      output: "<result>",
      results: [
        { file_id: "f1", filename: "travel.md", text: "Train tickets: second class." },
        { file_id: "f2", filename: "", text: "x".repeat(CHAT_SNIPPET_CHARS + 50) },
      ],
    },
  }).end!;
  const cited = turn.cite(end.hits, (fileId) => (fileId === "f1" ? "Travel policy" : "HR"));
  assert.deepEqual(cited[0], {
    event: "citation",
    data: { index: 1, title: "travel.md", source: "Travel policy", url: null, snippet: "Train tickets: second class." },
  });
  const second = cited[1]!.data as { index: number; title: string; snippet: string };
  assert.equal(second.index, 2);
  assert.equal(second.title, "f2");
  assert.equal([...second.snippet].length, CHAT_SNIPPET_CHARS);
  assert.deepEqual(
    turn.cite(end.hits.slice(0, 1), () => "Travel policy"),
    [],
  );
  turn.take({ event: HUB_TOOL_START, data: { index: 1, callId: "img", tool: "generate_image", arguments: '{"prompt":"a red fox"}' } });
  const image = turn.take({
    event: HUB_TOOL_END,
    data: { index: 1, status: "ok", output: "{}", images: [{ file_id: "obj1" }, { nope: 1 }] },
  }).end!;
  assert.deepEqual(image.images, [{ fileId: "obj1", prompt: "a red fox" }]);
  const attachment: ChatAttachment = { id: "att1", name: "image-1.png", mimeType: "image/png", size: 10, kind: "image", width: 1, height: 1 };
  assert.deepEqual(turn.image(attachment, "a red fox"), [{ event: "image", data: { attachment, prompt: "a red fox" } }]);
  assert.deepEqual(names(turn.chunk(delta({ content: "Here it is." }))), ["text.delta"]);
  assert.deepEqual(
    turn.parts.map((part) => part.type),
    ["tool", "citation", "citation", "tool", "image", "text"],
  );
});

test("failures end running tools as denied or error and map to error codes", () => {
  const denied = new ChatTurnBuilder();
  denied.take({ event: HUB_TOOL_START, data: { index: 0, callId: "c", tool: "t", arguments: "{}" } });
  denied.take({ event: HUB_FAIL, data: { message: "an MCP tool result was blocked by the guardrail policy", code: "guardrail_blocked" } });
  denied.close(false);
  assert.equal(denied.parts[0]?.type === "tool" && denied.parts[0].status, "denied");
  assert.deepEqual(denied.outcome({ stopped: false, toolLimit: false }), {
    finish: "error",
    error: { code: "GUARDRAIL_BLOCKED", detail: CHAT_ERRORS.GUARDRAIL_BLOCKED.detail },
  });
  const failed = new ChatTurnBuilder();
  failed.chunk(delta({ content: "Half" }));
  failed.take({ event: HUB_TOOL_START, data: { index: 0, callId: "c", tool: "t", arguments: "{}" } });
  failed.take({ event: HUB_FAIL, data: { message: "upstream\nstream   stalled" } });
  failed.close(false);
  assert.equal(failed.parts[1]?.type === "tool" && failed.parts[1].status, "error");
  assert.deepEqual(failed.outcome({ stopped: false, toolLimit: false }).error, {
    code: "UPSTREAM_ERROR",
    detail: CHAT_ERRORS.UPSTREAM_ERROR.detail,
  });
  const foreign = new ChatTurnBuilder();
  foreign.take({ event: HUB_FAIL, data: { message: "You exceeded your quota for org-1 (key sk-live-1234)", code: "insufficient_quota" } });
  assert.deepEqual(foreign.outcome({ stopped: false, toolLimit: false }).error, {
    code: "UPSTREAM_ERROR",
    detail: CHAT_ERRORS.UPSTREAM_ERROR.detail,
  });
  const crashed = new ChatTurnBuilder();
  crashed.fail("INTERNAL_ERROR");
  crashed.fail("BUDGET_EXCEEDED");
  assert.deepEqual(crashed.outcome({ stopped: false, toolLimit: false }).error, {
    code: "INTERNAL_ERROR",
    detail: CHAT_ERRORS.INTERNAL_ERROR.detail,
  });
  const stopped = new ChatTurnBuilder();
  stopped.take({ event: HUB_FAIL, data: { message: "aborted", code: "client_closed" } });
  assert.deepEqual(stopped.outcome({ stopped: true, toolLimit: false }), { finish: "stopped", error: null });
  const filtered = new ChatTurnBuilder();
  filtered.chunk(delta({}, "content_filter"));
  assert.equal(filtered.outcome({ stopped: false, toolLimit: false }).error?.code, "CONTENT_FILTERED");
  const cut = new ChatTurnBuilder();
  cut.chunk(delta({ content: "a" }, "length"));
  assert.deepEqual(cut.outcome({ stopped: false, toolLimit: false }), { finish: "length", error: null });
  const unfinished = new ChatTurnBuilder();
  unfinished.chunk(delta({ content: "a" }));
  assert.equal(unfinished.outcome({ stopped: false, toolLimit: false }).error?.code, "INCOMPLETE");
});

test("an answer that ends with nothing to show is incomplete, while tools, images, or a cut answer still count", () => {
  const incomplete = { finish: "error", error: { code: "INCOMPLETE", detail: CHAT_ERRORS.INCOMPLETE.detail } };
  const empty = new ChatTurnBuilder();
  empty.chunk(delta({ role: "assistant" }, "stop"));
  empty.close(false);
  assert.deepEqual(empty.outcome({ stopped: false, toolLimit: false }), incomplete);
  assert.deepEqual(empty.outcome({ stopped: true, toolLimit: false }), { finish: "stopped", error: null });
  const thought = new ChatTurnBuilder();
  thought.chunk(delta({ reasoning_content: "Hm." }));
  thought.chunk(delta({}, "stop"));
  thought.close(false);
  assert.deepEqual(thought.outcome({ stopped: false, toolLimit: false }), incomplete);
  const cut = new ChatTurnBuilder();
  cut.chunk(delta({ reasoning_content: "Hm." }, "length"));
  assert.deepEqual(cut.outcome({ stopped: false, toolLimit: false }), { finish: "length", error: null });
  const acted = new ChatTurnBuilder();
  acted.take({ event: HUB_TOOL_START, data: { index: 0, callId: "c", tool: "t", arguments: "{}" } });
  acted.take({ event: HUB_TOOL_END, data: { index: 0, status: "ok", output: "done" } });
  acted.chunk(delta({}, "stop"));
  acted.close(false);
  assert.deepEqual(acted.outcome({ stopped: false, toolLimit: false }), { finish: "stop", error: null });
  assert.deepEqual(new ChatTurnBuilder().outcome({ stopped: false, toolLimit: true }), { finish: "tool_limit", error: null });
});

test("transcripts are sealed so every tool call has its result and partial answers are kept", () => {
  const call = (id: string) => ({ id, type: "function", function: { name: "hub__a__b", arguments: "{}" } });
  const sealed = sealTranscript([
    { role: "assistant", content: null, tool_calls: [call("a"), call("b")] },
    { role: "tool", tool_call_id: "a", content: "A" },
    { role: "tool", tool_call_id: "x", content: "orphan" },
    { role: "assistant", content: null, tool_calls: [call("c")] },
    { role: "assistant", content: "done" },
  ]);
  assert.deepEqual(sealed, [
    { role: "assistant", content: null, tool_calls: [call("a")] },
    { role: "tool", tool_call_id: "a", content: "A" },
    { role: "assistant", content: "done" },
  ]);
  assert.deepEqual(withPartialAnswer([], "Hal"), [{ role: "assistant", content: "Hal" }]);
  assert.deepEqual(withPartialAnswer(sealed.slice(0, 2), "Hal"), [...sealed.slice(0, 2), { role: "assistant", content: "Hal" }]);
  assert.deepEqual(withPartialAnswer(sealed, "done"), sealed);
  assert.deepEqual(withPartialAnswer(sealed.slice(0, 2), ""), sealed.slice(0, 2));
});

test("history replays assistant transcripts, document blocks, and image notes", () => {
  assert.equal(documentBlock('a"b<c.md', "body"), '<document name="a&quot;b&lt;c.md">\nbody\n</document>');
  assert.deepEqual(userMessage({ text: "hi", attachments: [] }), { role: "user", content: "hi" });
  assert.deepEqual(
    userMessage({
      text: "What is in these?",
      attachments: [
        { kind: "image", name: "a.png", dataUrl: "data:image/png;base64,AA" },
        { kind: "image_note", name: "b.png", reason: "vision" },
        { kind: "document", name: "notes.md", text: "# Notes" },
        { kind: "file", name: "scan.pdf", dataUrl: "data:application/pdf;base64,JVBE" },
        { kind: "document_note", name: "broken.docx", reason: "unreadable" },
      ],
    }),
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
        { type: "text", text: imageNote("b.png", "vision") },
        { type: "text", text: documentBlock("notes.md", "# Notes") },
        { type: "file", file: { filename: "scan.pdf", file_data: "data:application/pdf;base64,JVBE" } },
        { type: "text", text: "[Document broken.docx: its content could not be read.]" },
        { type: "text", text: "What is in these?" },
      ],
    },
  );
  const transcript = [
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "hub__a__b", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: "A" },
    { role: "assistant", content: "Answer" },
  ];
  assert.deepEqual(assistantMessages({ transcript, parts: [{ type: "text", text: "ignored" }] }), transcript);
  assert.deepEqual(
    assistantMessages({
      transcript: [],
      parts: [
        { type: "text", text: "Hello" },
        { type: "text", text: " there" },
      ],
    }),
    [{ role: "assistant", content: "Hello there" }],
  );
  assert.deepEqual(assistantMessages({ transcript: [], parts: [] }), []);
  assert.deepEqual([...recentImageIds(["a", "b", "c"], 2)], ["b", "c"]);
});

test("the context window drops the oldest exchanges but never the system prompt or the new message", () => {
  const turns: HistoryTurn[] = [];
  for (let index = 0; index < 6; index++) {
    turns.push({ role: "user", text: `question ${index} ${"x".repeat(4_000)}`, attachments: [] });
    turns.push({ role: "assistant", messages: [{ role: "assistant", content: `answer ${index} ${"y".repeat(4_000)}` }] });
  }
  turns.push({ role: "user", text: "latest", attachments: [] });
  const all = buildMessages({ system: "Be brief.", turns, contextTokens: null });
  assert.equal(all.length, 14);
  const trimmed = buildMessages({ system: "Be brief.", turns, contextTokens: 8_192 + answerReserve(8_192) + 100 });
  assert.equal(trimmed[0]!.role, "system");
  assert.equal(trimmed[trimmed.length - 1]!.content, "latest");
  assert.equal(trimmed[1]!.role, "user");
  assert.ok(trimmed.length < all.length);
  assert.ok(String(trimmed[1]!.content).startsWith("question "));
  const total = trimmed.reduce((sum, message) => sum + messageTokens(message), 0);
  assert.ok(total <= 8_192 + 100);
  const tiny = buildMessages({ system: "", turns, contextTokens: 100 });
  assert.deepEqual(tiny, [{ role: "user", content: "latest" }]);
  assert.equal(
    messageTokens({ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(40_000)}` } }] }) < 1_100,
    true,
  );
});

test("large images are downscaled for the model and small ones keep their size and type", async () => {
  const big = new Uint8Array(
    await sharp({ create: { width: 3000, height: 1500, channels: 3, background: "#336699" } })
      .png()
      .toBuffer(),
  );
  const scaled = await modelImage(big, "image/png");
  const meta = await sharp(scaled.bytes).metadata();
  assert.deepEqual([scaled.mimeType, meta.width, meta.height], ["image/png", CHAT_IMAGE_MAX_PX, 1024]);
  const small = new Uint8Array(
    await sharp({ create: { width: 20, height: 10, channels: 3, background: "#336699" } })
      .jpeg()
      .toBuffer(),
  );
  const kept = await modelImage(small, "image/jpeg");
  const keptMeta = await sharp(kept.bytes).metadata();
  assert.deepEqual([kept.mimeType, keptMeta.format, keptMeta.width, keptMeta.height], ["image/jpeg", "jpeg", 20, 10]);
  const gif = new Uint8Array(
    await sharp({ create: { width: 20, height: 10, channels: 3, background: "#336699" } })
      .gif()
      .toBuffer(),
  );
  assert.equal((await modelImage(gif, "image/gif")).mimeType, "image/png");
});

test("titles are cleaned and fall back to the start of the first message", () => {
  assert.equal(cleanTitle('"Trip to Bern."\nMore text'), "Trip to Bern");
  assert.equal(cleanTitle("<think>hmm</think>\nTitle: **Budget plan**"), "Budget plan");
  assert.equal(cleanTitle("   \n "), "");
  assert.equal(fallbackTitle("  Plan   my\ntrip "), "Plan my trip");
  assert.equal(fallbackTitle("a".repeat(80)), `${"a".repeat(60)}…`);
});

test("the turn cost sums every log row once all model rounds are written", () => {
  const row = (endpoint: string, cost: number, prompt = 0, completion = 0) => ({
    endpoint,
    cost,
    promptTokens: prompt,
    completionTokens: completion,
    cacheReadTokens: 0,
  });
  const rows = [row(CHAT_ENDPOINT, 0.01, 10, 2), row("/v1/images/generations", 0.04), row(CHAT_ENDPOINT, 0.02, 12, 3)];
  const done = summarizeTurn(rows, 2);
  assert.ok(Math.abs(done.costUsd! - 0.07) < 1e-9);
  assert.deepEqual(done.usage, { prompt_tokens: 22, completion_tokens: 5, total_tokens: 27, prompt_tokens_details: { cached_tokens: 0 } });
  assert.equal(summarizeTurn(rows.slice(0, 2), 2).costUsd, null);
  assert.deepEqual(summarizeTurn([], 1), { costUsd: null, usage: null });
});

function effective(serverId: string, toolNames: string[], pinned?: string[]) {
  return {
    serverId,
    serverName: serverId,
    tools: toolNames.map((name) => ({ name, title: "", description: "", inputSchema: { type: "object" } })),
    level: "all" as const,
    ...(pinned ? { pinned } : {}),
  };
}

function recordOf(id: string, kind: string, spec: JsonMap = {}) {
  return serverRecord({
    id,
    name: id,
    url: kind === "media" ? "llmhub:media" : "https://mcp.example.test",
    authType: "none",
    authHeader: "",
    authSecret: "",
    internal: false,
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: "",
    kind,
    spec,
  });
}

test("the conversation selection only narrows the granted servers, and image generation has its own switch", () => {
  const imageSpec = { image: { model: "img" }, speech: { model: "tts" } };
  const mediaTools = mediaToolSpecs(mediaSpec(imageSpec)).map((tool) => tool.name);
  const servers = [
    effective("crm", ["search", "update"], ["update"]),
    effective("media", mediaTools),
    effective("other-media", ["generate_image"]),
  ];
  const records = new Map([
    ["crm", recordOf("crm", "remote")],
    ["media", recordOf("media", "media", imageSpec)],
    ["other-media", recordOf("other-media", "media", { image: { model: "img2" } })],
  ]);
  const meta = new Map([
    ["crm", { description: "", kind: "remote" as const }],
    ["media", { description: "", kind: "media" as const }],
    ["other-media", { description: "", kind: "media" as const }],
  ]);
  const image = imageServerOf(servers, records);
  assert.deepEqual(image, { serverId: "media", model: "img" });
  const grants = { servers, meta, records, image };
  const pick = (serverIds: string[], imageGeneration: boolean) =>
    selectedServers(grants, { serverIds, imageGeneration }).map((server) => [
      server.serverId,
      server.tools.map((tool) => tool.name),
      server.pinned ?? [],
    ]);
  assert.deepEqual(pick([], false), []);
  assert.deepEqual(pick(["missing", "blocked"], false), []);
  assert.deepEqual(pick(["crm"], false), [["crm", ["search", "update"], ["update"]]]);
  assert.deepEqual(pick([], true), [["media", ["generate_image"], []]]);
  assert.deepEqual(pick(["media"], false), [["media", ["text_to_speech"], []]]);
  assert.deepEqual(pick(["media", "other-media"], true), [["media", ["generate_image", "text_to_speech"], []]]);
  assert.equal(listedTools(servers[1]!, "media"), 1);
  assert.equal(listedTools(servers[2]!, "media"), 0);
  assert.equal(listedTools(servers[0]!, "remote"), 2);
  assert.equal(imageServerOf([effective("crm", ["generate_image"])], records), null);
});

test("generated images reach the chat as file ids while the model only learns they are shown", async () => {
  const outcome = {
    text: JSON.stringify({
      images: [{ url: "https://hub.example.test/api/media/o1?signature=x", file_id: "o1", content_type: "image/png", revised_prompt: "a fox" }],
      note: "Links open without an API key.",
    }),
    isError: false,
  };
  const inner = { call: async () => outcome, timeoutMs: () => 1_000, close: async () => {} };
  const executor = chatExecutor(inner, { image: { serverId: "media", model: "img" } });
  const bound = (serverId: string, name: string): McpBoundTool => ({
    name: `hub__${serverId}__${name}`,
    serverId,
    serverName: serverId,
    tool: { name, title: "", description: "", inputSchema: {} },
  });
  const shown = await executor.call(bound("media", "generate_image"), {}, AbortSignal.timeout(1_000));
  assert.doesNotMatch(shown.text, /https?:/);
  assert.deepEqual(JSON.parse(shown.text), { images: [{ image: 1, revised_prompt: "a fox" }], note: CHAT_IMAGE_NOTE });
  assert.deepEqual(shown.structured, { images: [{ file_id: "o1", revised_prompt: "a fox" }] });
  assert.equal((await executor.call(bound("other", "generate_image"), {}, AbortSignal.timeout(1_000))).text, outcome.text);
  const failing = chatExecutor(
    { ...inner, call: async () => ({ text: "generate_image failed.", isError: true }) },
    { image: { serverId: "media", model: "img" } },
  );
  assert.deepEqual(await failing.call(bound("media", "generate_image"), {}, AbortSignal.timeout(1_000)), {
    text: "generate_image failed.",
    isError: true,
  });
});
