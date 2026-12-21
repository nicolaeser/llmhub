import { gateway, gatewayRequest, groupRow, resetGateway, setKeyOverride } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll, beforeEach } from "bun:test";
import { seal } from "@/lib/crypto";
import { cacheBypassed } from "@/lib/gateway/cache/response-cache";
import { relayEvent } from "@/lib/gateway/protocols/sse";
import { defaultGuardrails } from "@/lib/gateway/safety/guardrails";
import { PiiVault } from "@/lib/gateway/safety/pii-vault";
import { restoreMessagesSse } from "@/lib/gateway/safety/restore-messages";
import type { JsonMap } from "@/types/gateway";

const TOOL_ID = "toolu_01";
const MCP_TOOL_ID = "toolu_hub";
const MCP_TOOL = "hub__weather__forecast";
const SAFEGUARD_RESULTS = { tool_use_verdicts: [{ tool_use_id: TOOL_ID, decision: "allow", extra: { nested: true } }] };
const HUB_RESULTS = { tool_use_verdicts: [{ tool_use_id: MCP_TOOL_ID, decision: "allow", extra: { nested: false } }] };
const EMAIL = ["ada", "acme.com"].join("@");
const PLACEHOLDER = ["[EMAIL", "ADDRESS", "1]"].join("_");
const RAW_DELTA =
  '{"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": null, "safeguard_results": ' +
  '{"tool_use_verdicts": [{"tool_use_id": "toolu_01", "decision": "allow", "extra": {"nested": true, "score": 1.0, "note": "caf\\u00e9"}}]}}, ' +
  '"usage": {"output_tokens": 9}}';
const PING = 'event: ping\ndata: {"type": "ping"}\n\n';

let counter = 0;
let port = 0;

const mcpServer = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  if (req.method === "DELETE") {
    res.writeHead(204).end();
    return;
  }
  const body = JSON.parse(raw) as JsonMap;
  const event = { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "Sunny in Bern" }] } };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`event: message\ndata: ${JSON.stringify(event)}\n\n`);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  port = (mcpServer.address() as AddressInfo).port;
});

afterAll(() => {
  mcpServer.close();
});

beforeEach(() => {
  resetGateway();
});

function anthropicGroup(): string {
  counter += 1;
  const alias = `claude-auto-${counter}`;
  gateway.groups.set(
    alias,
    groupRow(alias, {
      vendor: "anthropic",
      deployments: [
        {
          id: `${alias}-route`,
          kind: "anthropic",
          baseUrl: "https://anthropic.upstream.test",
          model: "claude-test",
          weight: 1,
          costInput: 0,
          costOutput: 0,
          providerId: `${alias}-key`,
          provider: {
            id: `${alias}-key`,
            kind: "anthropic",
            baseUrl: "",
            apiKey: seal("sk-ant-test"),
            zdr: false,
            retentionDays: null,
            region: "",
            noTraining: false,
            enabled: true,
            restricted: false,
            assignments: [],
            login: null,
          },
        },
      ],
    }),
  );
  return alias;
}

function chatGroup(): string {
  counter += 1;
  const alias = `chat-auto-${counter}`;
  gateway.groups.set(alias, groupRow(alias));
  return alias;
}

function mcpServerRow() {
  return {
    id: "srv1",
    name: "weather",
    url: `http://127.0.0.1:${port}/mcp`,
    authType: "bearer",
    authHeader: "",
    authSecret: seal("mcp-secret"),
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: "2026-07-28",
    internal: true,
    enabled: true,
    global: false,
    globalAccess: "all",
    toolsRestricted: false,
    allowedTools: [],
    tools: [{ name: "forecast", description: "Weather forecast", inputSchema: { type: "object", properties: { city: { type: "string" } } } }],
    assignments: [
      {
        serverId: "srv1",
        orgId: null,
        teamId: null,
        projectId: null,
        memberId: null,
        keyId: "key-1",
        access: "all",
        extraTools: [],
        blockedTools: [],
      },
    ],
  };
}

function sse(type: string, data: JsonMap): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

function start(id = "msg_1"): string {
  return sse("message_start", {
    message: { id, type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 40, output_tokens: 1 } },
  });
}

function toolBlock(index: number, id: string, name: string, json: string): string[] {
  return [
    sse("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } }),
    sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json } }),
    sse("content_block_stop", { index }),
  ];
}

function textBlock(index: number, text: string): string[] {
  return [
    sse("content_block_start", { index, content_block: { type: "text", text: "" } }),
    sse("content_block_delta", { index, delta: { type: "text_delta", text } }),
    sse("content_block_stop", { index }),
  ];
}

function closing(results: JsonMap, extra: JsonMap = {}): string[] {
  return [
    sse("message_delta", {
      delta: { stop_reason: "tool_use", stop_sequence: null, safeguard_results: results },
      usage: { output_tokens: 9 },
      ...extra,
    }),
    sse("message_stop", {}),
  ];
}

function upstream(frames: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Frame = { event: string; data: string; json: JsonMap };

function frames(text: string): Frame[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "{}";
      return { event, data, json: JSON.parse(data) as JsonMap };
    });
}

function toolIds(list: Frame[]): unknown[] {
  return list
    .filter((frame) => frame.event === "content_block_start")
    .map((frame) => frame.json.content_block as JsonMap)
    .filter((block) => block.type === "tool_use")
    .map((block) => block.id);
}

function finalDelta(list: Frame[]): JsonMap {
  const deltas = list.filter((frame) => frame.event === "message_delta");
  assert.equal(deltas.length, 1);
  return deltas[0]!.json;
}

function sameBytes(actual: unknown, expected: unknown): void {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

const CLIENT_TOOLS = [
  { name: "Bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } } } },
];

async function messages(body: JsonMap, headers: Record<string, string> = {}): Promise<Response> {
  const { POST } = await import("@/app/api/v1/messages/route");
  return POST(gatewayRequest("/api/v1/messages", { max_tokens: 64, ...body }, { "anthropic-version": "2023-06-01", ...headers }));
}

function ask(model: string, content = "Run ls", stream = true): JsonMap {
  return { model, stream, tools: CLIENT_TOOLS, messages: [{ role: "user", content }] };
}

test("a streamed answer reaches the client with pings, tool_use ids, and the final message_delta byte for byte", async () => {
  const alias = anthropicGroup();
  gateway.reply = () =>
    upstream([
      start(),
      PING,
      ...toolBlock(0, TOOL_ID, "Bash", '{"command":"ls"}'),
      `event: message_delta\ndata: ${RAW_DELTA}\n\n`,
      sse("message_stop", {}),
    ]);
  const res = await messages(ask(alias), { "anthropic-beta": "dangerous-tool-use-2026-09-03" });
  assert.equal(res.status, 200);
  const list = frames(await res.text());
  assert.deepEqual(
    list.map((frame) => frame.event),
    ["message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  assert.equal(list[1]!.data, '{"type": "ping"}');
  assert.deepEqual(toolIds(list), [TOOL_ID]);
  assert.equal(list.find((frame) => frame.event === "message_delta")!.data, RAW_DELTA);
});

test("the relay forwards each event as it arrives instead of buffering the stream", async () => {
  const alias = anthropicGroup();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const encoder = new TextEncoder();
  let pulls = 0;
  gateway.reply = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(encoder.encode(start() + PING));
            return;
          }
          await held;
          for (const frame of [...toolBlock(0, TOOL_ID, "Bash", "{}"), ...closing(SAFEGUARD_RESULTS)]) controller.enqueue(encoder.encode(frame));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  const res = await messages(ask(alias));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  const early = (async () => {
    while (!seen.includes("event: ping")) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
    }
    return seen;
  })();
  const beforeRelease = await Promise.race([early, new Promise<null>((resolve) => setTimeout(resolve, 2000, null))]);
  assert.ok(beforeRelease !== null && beforeRelease.includes("event: ping"));
  assert.equal(beforeRelease.includes("content_block_start"), false);
  release();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  const list = frames(seen);
  assert.equal(list.at(-1)?.event, "message_stop");
  sameBytes((finalDelta(list).delta as JsonMap).safeguard_results, SAFEGUARD_RESULTS);
});

test("a non-streaming answer keeps top-level safeguard_results and the tool_use ids", async () => {
  const alias = anthropicGroup();
  gateway.reply = () =>
    Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [
        { type: "text", text: "Listing." },
        { type: "tool_use", id: TOOL_ID, name: "Bash", input: { command: "ls" } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 40, output_tokens: 9 },
      safeguard_results: SAFEGUARD_RESULTS,
    });
  const res = await messages(ask(alias, "Run ls", false));
  assert.equal(res.status, 200);
  const json = (await res.json()) as JsonMap;
  sameBytes(json.safeguard_results, SAFEGUARD_RESULTS);
  assert.deepEqual(
    (json.content as JsonMap[]).map((block) => block.id ?? null),
    [null, TOOL_ID],
  );
  assert.equal(json.model, alias);
});

test("PII restore puts real values into text and tool input but leaves safeguard_results and tool ids untouched", async () => {
  gateway.enterprise = { pii: { enabled: true, mode: "restore", output: false, entities: ["EMAIL_ADDRESS"] } };
  const alias = anthropicGroup();
  const results = { tool_use_verdicts: [{ tool_use_id: TOOL_ID, decision: "allow", extra: { nested: true }, reason: `mails ${PLACEHOLDER}` }] };
  gateway.reply = () =>
    upstream([
      start(),
      PING,
      ...textBlock(0, `Mailing ${PLACEHOLDER}.`),
      ...toolBlock(1, TOOL_ID, "Bash", JSON.stringify({ command: `mail ${PLACEHOLDER}` })),
      ...closing(results),
    ]);
  const res = await messages(ask(alias, `Mail ${EMAIL} the listing`));
  const text = await res.text();
  const list = frames(text);
  const said = list.filter((frame) => frame.event === "content_block_delta").map((frame) => frame.json.delta as JsonMap);
  assert.equal(
    said
      .filter((delta) => delta.type === "text_delta")
      .map((delta) => delta.text)
      .join(""),
    `Mailing ${EMAIL}.`,
  );
  assert.deepEqual(
    JSON.parse(
      said
        .filter((delta) => delta.type === "input_json_delta")
        .map((delta) => delta.partial_json)
        .join(""),
    ),
    {
      command: `mail ${EMAIL}`,
    },
  );
  assert.deepEqual(toolIds(list), [TOOL_ID]);
  sameBytes((finalDelta(list).delta as JsonMap).safeguard_results, results);
  assert.ok(list.some((frame) => frame.event === "ping"));
  assert.equal(list.at(-1)?.event, "message_stop");
});

test("PII restore of a non-streaming answer leaves top-level safeguard_results untouched", async () => {
  gateway.enterprise = { pii: { enabled: true, mode: "restore", output: false, entities: ["EMAIL_ADDRESS"] } };
  const alias = anthropicGroup();
  const results = { tool_use_verdicts: [{ tool_use_id: TOOL_ID, decision: "allow", extra: { nested: true }, reason: `mails ${PLACEHOLDER}` }] };
  gateway.reply = () =>
    Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "tool_use", id: TOOL_ID, name: "Bash", input: { command: `mail ${PLACEHOLDER}` } }],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 40, output_tokens: 9 },
      safeguard_results: results,
    });
  const res = await messages(ask(alias, `Mail ${EMAIL} the listing`, false));
  const json = (await res.json()) as JsonMap;
  const block = (json.content as JsonMap[])[0]!;
  assert.equal(block.id, TOOL_ID);
  assert.deepEqual(block.input, { command: `mail ${EMAIL}` });
  sameBytes(json.safeguard_results, results);
});

test("the Messages restorer passes events it does not change through byte for byte", async () => {
  const vault = new PiiVault();
  const token = vault.placeholder("EMAIL_ADDRESS", EMAIL);
  const text = await restoreMessagesSse(
    upstream([
      PING,
      `event: message_delta\ndata: ${RAW_DELTA}\n\n`,
      sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: token } }),
    ]),
    vault,
  ).text();
  const list = frames(text);
  assert.equal(list[0]!.data, '{"type": "ping"}');
  assert.equal(list[1]!.data, RAW_DELTA);
  assert.equal((list[2]!.json.delta as JsonMap).text, EMAIL);
});

test("a guardrail block drops later blocks with their stop events but keeps the verdicts in message_delta", async () => {
  const alias = anthropicGroup();
  setKeyOverride({
    guardrails: {
      ...defaultGuardrails(),
      rules: [
        { id: "r1", name: "Codenames", kind: "denylist", target: "output", action: "block", patterns: ["Project Falcon"], caseSensitive: false },
      ],
    },
  });
  gateway.reply = () =>
    upstream([
      start(),
      ...textBlock(0, "The codename is Project Falcon."),
      ...toolBlock(1, TOOL_ID, "Bash", "{}"),
      ...closing(SAFEGUARD_RESULTS),
    ]);
  const res = await messages(ask(alias));
  const list = frames(await res.text());
  assert.deepEqual(
    list.map((frame) => [frame.event, frame.json.index ?? null]),
    [
      ["message_start", null],
      ["content_block_start", 0],
      ["content_block_stop", 0],
      ["message_delta", null],
      ["message_stop", null],
    ],
  );
  const delta = finalDelta(list).delta as JsonMap;
  assert.equal(delta.stop_reason, "refusal");
  sameBytes(delta.safeguard_results, SAFEGUARD_RESULTS);
});

test("the streamed MCP loop shows the last round's verdicts with the caller's tool_use and hides the hub's", async () => {
  const alias = anthropicGroup();
  recordedDb.handlers = { McpServer: { first: () => mcpServerRow(), all: () => [mcpServerRow()] } };
  const rounds = [
    [start("msg_1"), ...textBlock(0, "Checking. "), ...toolBlock(1, MCP_TOOL_ID, MCP_TOOL, '{"city":"Bern"}'), ...closing(HUB_RESULTS)],
    [
      start("msg_2"),
      PING,
      ...toolBlock(0, TOOL_ID, "Bash", '{"command":"ls"}'),
      ...closing(SAFEGUARD_RESULTS, { context_management: { applied_edits: [] } }),
    ],
  ];
  let calls = 0;
  gateway.reply = () => upstream(rounds[calls++] ?? []);
  const res = await messages(ask(alias, "Weather in Bern, then run ls"));
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(calls, 2);
  const list = frames(text);
  assert.equal(text.includes(MCP_TOOL_ID), false);
  assert.deepEqual(toolIds(list), [TOOL_ID]);
  assert.ok(list.some((frame) => frame.event === "ping"));
  const closingEvent = finalDelta(list);
  const delta = closingEvent.delta as JsonMap;
  assert.equal(delta.stop_reason, "tool_use");
  sameBytes(delta.safeguard_results, SAFEGUARD_RESULTS);
  assert.deepEqual(closingEvent.context_management, { applied_edits: [] });
  assert.equal(list.at(-1)?.event, "message_stop");
});

test("the non-streaming MCP loop returns the last round's verdicts with the caller's tool_use", async () => {
  const alias = anthropicGroup();
  recordedDb.handlers = { McpServer: { first: () => mcpServerRow(), all: () => [mcpServerRow()] } };
  const reply = (id: string, content: JsonMap[], results: JsonMap) =>
    Response.json({
      id,
      type: "message",
      role: "assistant",
      model: "claude-test",
      content,
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 40, output_tokens: 9 },
      safeguard_results: results,
    });
  const rounds = [
    () => reply("msg_1", [{ type: "tool_use", id: MCP_TOOL_ID, name: MCP_TOOL, input: { city: "Bern" } }], HUB_RESULTS),
    () => reply("msg_2", [{ type: "tool_use", id: TOOL_ID, name: "Bash", input: { command: "ls" } }], SAFEGUARD_RESULTS),
  ];
  let calls = 0;
  gateway.reply = () => rounds[calls++]!();
  const res = await messages(ask(alias, "Weather in Bern, then run ls", false));
  const json = (await res.json()) as JsonMap;
  assert.equal(calls, 2);
  assert.deepEqual(
    (json.content as JsonMap[]).map((block) => block.id),
    [TOOL_ID],
  );
  assert.equal(json.stop_reason, "tool_use");
  sameBytes(json.safeguard_results, SAFEGUARD_RESULTS);
});

function chatChunk(delta: JsonMap, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

test("translated upstreams produce no safeguard_results", async () => {
  const alias = chatGroup();
  gateway.reply = () =>
    upstream([
      chatChunk({
        role: "assistant",
        tool_calls: [{ index: 0, id: TOOL_ID, type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }],
      }),
      chatChunk({}, "tool_calls"),
      "data: [DONE]\n\n",
    ]);
  const streamed = await (await messages(ask(alias))).text();
  assert.deepEqual(toolIds(frames(streamed)), [TOOL_ID]);
  assert.equal(streamed.includes("safeguard_results"), false);
  assert.equal(frames(streamed).at(-1)?.event, "message_stop");
  gateway.reply = () =>
    Response.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: "m",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  const json = (await (await messages(ask(alias, "Run ls", false))).json()) as JsonMap;
  assert.equal("safeguard_results" in json, false);
});

test("requests that carry safeguards bypass the response cache", async () => {
  assert.equal(cacheBypassed(new Headers(), { model: "m", messages: [], safeguards: { session: { mode: "auto" } } }), true);
  assert.equal(cacheBypassed(new Headers(), { model: "m", messages: [] }), false);
  const alias = chatGroup();
  gateway.enterprise = { cache_ttl_seconds: 300 };
  const { POST } = await import("@/app/api/v1/chat/completions/route");
  const body = { model: alias, messages: [{ role: "user", content: "Run ls" }], safeguards: { session: { mode: "auto" } } };
  for (const attempt of [1, 2]) {
    const res = await POST(gatewayRequest("/api/v1/chat/completions", body));
    assert.equal(res.status, 200);
    assert.notEqual(res.headers.get("x-hub-cache"), "HIT");
    assert.equal(gateway.upstream.length, attempt);
  }
});

test("relayEvent keeps the upstream bytes of an event the map leaves alone and reserializes a changed one", () => {
  const keep = relayEvent(`event: message_delta\ndata: ${RAW_DELTA}`, { map: (json) => json });
  assert.equal(keep, `event: message_delta\ndata: ${RAW_DELTA}\n\n`);
  const changed = relayEvent(`event: message_delta\ndata: ${RAW_DELTA}`, {
    map: (json) => ({ ...json, usage: { output_tokens: 10 } }),
  });
  const data = JSON.parse(changed!.split("data: ")[1]!) as JsonMap;
  assert.deepEqual(data.usage, { output_tokens: 10 });
  assert.equal(
    JSON.stringify((data.delta as JsonMap).safeguard_results),
    JSON.stringify((JSON.parse(RAW_DELTA) as JsonMap & { delta: JsonMap }).delta.safeguard_results),
  );
});
