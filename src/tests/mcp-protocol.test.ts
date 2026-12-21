import "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { MCP_PROTOCOL_VERSION, McpClient } from "@/lib/mcp/client";
import {
  answerMcp,
  INVALID_PARAMS,
  McpEndpointError,
  RESOURCE_NOT_FOUND,
  resourceNotFound,
  serveMcpPost,
  type McpCallContext,
  type McpEndpointFeatures,
  type McpEndpointTools,
  type McpTransportOptions,
} from "@/lib/mcp/endpoint";
import { cursorOffset, offsetCursor } from "@/lib/mcp/endpoint-features";
import { watchMcpLists } from "@/lib/mcp/endpoint-listen";
import { openRequestState, readMcpSession, signRequestState } from "@/lib/mcp/endpoint-session";
import { parseKbUri } from "@/lib/mcp/kb-resources";
import { relayHooks, scrubSecrets } from "@/lib/mcp/upstream";
import { sseEvents } from "@/lib/mcp/sse";
import type { JsonMap } from "@/types/gateway";
import type { McpFetch } from "@/types/mcp";

const META = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

const signal = () => AbortSignal.timeout(5_000);

type Seen = { context?: McpCallContext; aborted?: boolean };

function features(): McpEndpointFeatures {
  return {
    resources: {
      subscribe: true,
      listChanged: true,
      async list(cursor) {
        const offset = cursorOffset(cursor);
        if (offset === null) throw new McpEndpointError(INVALID_PARAMS, "Invalid cursor");
        return offset
          ? { items: [{ uri: "lab://b", name: "b" }] }
          : { items: [{ uri: "lab://a", name: "a", icons: [{ src: "https://icons.test/a.png" }] }], nextCursor: offsetCursor(1) };
      },
      async templates() {
        return { items: [{ uriTemplate: "lab://{name}", name: "lab" }] };
      },
      async read(uri) {
        if (uri !== "lab://a") throw resourceNotFound(uri);
        return [{ uri, mimeType: "text/plain", text: "alpha" }];
      },
      async versions(uris) {
        return new Map(uris.map((uri) => [uri, "1"]));
      },
    },
    prompts: {
      listChanged: false,
      async list() {
        return { items: [{ name: "greet", title: "Greet", arguments: [{ name: "who", required: true }] }] };
      },
      async get(name, args) {
        if (name !== "greet") throw new McpEndpointError(INVALID_PARAMS, "Unknown prompt");
        return {
          messages: [
            { role: "user", content: { type: "text", text: `Hello ${args.who}` } },
            { role: "user", content: { type: "resource_link", uri: "lab://a", name: "a" } },
          ],
        };
      },
    },
    async complete(ref, argument) {
      return { values: ["alice", "albert", "bob"].filter((value) => value.startsWith(argument.value)) };
    },
  };
}

function labTools(seen: Seen = {}, count = 1): McpEndpointTools {
  return {
    info: { name: "lab", version: "1.0.0", icons: [{ src: "https://icons.test/lab.png" }] },
    async list() {
      return Array.from({ length: count }, (_, index) => ({
        name: index ? `tool_${index}` : "echo",
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        icons: [{ src: "https://icons.test/echo.png" }],
        annotations: { readOnlyHint: true },
      }));
    },
    async call(name, args, callSignal, protocolVersion, context) {
      seen.context = context;
      if (name === "slow") {
        context?.progress(1, 2, "half");
        await new Promise<void>((resolve) => {
          callSignal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 2_000).unref();
        });
        seen.aborted = callSignal.aborted;
        return { content: [{ type: "text", text: "slow done" }], isError: false };
      }
      if (name === "confirm") {
        const answer = await context?.elicit("confirm", {
          mode: "form",
          message: "Delete?",
          requestedSchema: { type: "object", properties: {} },
        });
        return { content: [{ type: "text", text: `answer ${String(answer?.action ?? "none")}` }], isError: false };
      }
      return {
        content: [
          { type: "text", text: `echo ${String(args.text)}` },
          { type: "resource_link", uri: "lab://a", name: "a" },
          { type: "audio", data: "AAAA", mimeType: "audio/wav" },
        ],
        structuredContent: { echoed: args.text ?? null, version: protocolVersion ?? "" },
        isError: false,
      };
    },
    features: async () => features(),
  };
}

function legacy(method: string, params: JsonMap = {}, id: unknown = 1): JsonMap {
  return { jsonrpc: "2.0", id, method, params };
}

function modern(method: string, params: JsonMap = {}, id: unknown = 1, meta: JsonMap = META): JsonMap {
  return { jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } };
}

function modernHeaders(method: string, name?: string): Headers {
  return new Headers({ "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}) });
}

function resultOf(body: unknown): JsonMap {
  return (body as JsonMap).result as JsonMap;
}

function errorOf(body: unknown): JsonMap {
  return (body as JsonMap).error as JsonMap;
}

async function events(res: Response): Promise<JsonMap[]> {
  const out: JsonMap[] = [];
  for await (const event of sseEvents(res.body!, { total: 1 << 20, event: 1 << 20 })) {
    if (event.data.trim()) out.push(JSON.parse(event.data) as JsonMap);
  }
  return out;
}

const OWNER = "key:protocol-test";

function transport(tools: McpEndpointTools): McpTransportOptions {
  return { owner: OWNER, scopePath: "/api/v1/mcp/lab", reload: async () => tools };
}

function post(tools: McpEndpointTools, body: unknown, headers: Record<string, string> = {}, abort?: AbortSignal): Promise<Response> {
  const req = new Request("http://hub.test/api/v1/mcp/lab", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
    signal: abort,
  });
  return serveMcpPost(req, tools, transport(tools));
}

test("initialize advertises the features each protocol version knows", async () => {
  const tools = labTools();
  const old = resultOf((await answerMcp(legacy("initialize", { protocolVersion: "2024-11-05" }), new Headers(), tools, signal())).body);
  assert.deepEqual(old.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
    logging: {},
  });
  assert.equal((old.serverInfo as JsonMap).icons, undefined);
  const current = resultOf((await answerMcp(legacy("initialize", { protocolVersion: "2025-11-25" }), new Headers(), tools, signal())).body);
  assert.deepEqual(current.capabilities, {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
    completions: {},
    logging: {},
  });
  assert.deepEqual((current.serverInfo as JsonMap).icons, [{ src: "https://icons.test/lab.png" }]);
  const discovered = await answerMcp(modern("server/discover"), modernHeaders("server/discover"), tools, signal());
  const capabilities = resultOf(discovered.body).capabilities as JsonMap;
  assert.deepEqual(capabilities.completions, {});
  assert.equal(capabilities.logging, undefined);
});

test("tool cards and results follow the negotiated version", async () => {
  const tools = labTools();
  const headers = (version: string) => new Headers({ "MCP-Protocol-Version": version });
  const oldList = resultOf((await answerMcp(legacy("tools/list"), headers("2024-11-05"), tools, signal())).body);
  assert.deepEqual((oldList.tools as JsonMap[])[0], { name: "echo", inputSchema: { type: "object" } });
  const newList = resultOf((await answerMcp(legacy("tools/list"), headers("2025-11-25"), tools, signal())).body);
  assert.deepEqual(Object.keys((newList.tools as JsonMap[])[0]!).sort(), ["annotations", "icons", "inputSchema", "name", "outputSchema"]);

  const call = legacy("tools/call", { name: "echo", arguments: { text: "hi" } });
  const old = resultOf((await answerMcp(call, headers("2024-11-05"), tools, signal())).body);
  assert.equal(old.structuredContent, undefined);
  assert.deepEqual(
    (old.content as JsonMap[]).map((item) => item.type),
    ["text", "text", "text"],
  );
  const mid = resultOf((await answerMcp(call, headers("2025-03-26"), tools, signal())).body);
  assert.deepEqual(
    (mid.content as JsonMap[]).map((item) => item.type),
    ["text", "text", "audio"],
  );
  const current = resultOf((await answerMcp(call, headers("2025-06-18"), tools, signal())).body);
  assert.deepEqual(
    (current.content as JsonMap[]).map((item) => item.type),
    ["text", "resource_link", "audio"],
  );
  assert.deepEqual(current.structuredContent, { echoed: "hi", version: "2025-06-18" });
});

test("tools/list pages with opaque cursors and rejects foreign ones", async () => {
  const tools = labTools({}, 250);
  const first = resultOf((await answerMcp(legacy("tools/list"), new Headers(), tools, signal())).body);
  assert.equal((first.tools as JsonMap[]).length, 200);
  assert.equal(typeof first.nextCursor, "string");
  const second = resultOf((await answerMcp(legacy("tools/list", { cursor: first.nextCursor }), new Headers(), tools, signal())).body);
  assert.equal((second.tools as JsonMap[]).length, 50);
  assert.equal(second.nextCursor, undefined);
  const bad = await answerMcp(legacy("tools/list", { cursor: "not-ours" }), new Headers(), tools, signal());
  assert.equal(errorOf(bad.body).code, INVALID_PARAMS);
});

test("resources, templates, prompts, and completion answer in both eras", async () => {
  const tools = labTools();
  const listed = resultOf(
    (await answerMcp(legacy("resources/list"), new Headers({ "MCP-Protocol-Version": "2025-06-18" }), tools, signal())).body,
  );
  assert.deepEqual(listed.resources, [{ uri: "lab://a", name: "a" }]);
  const next = resultOf((await answerMcp(legacy("resources/list", { cursor: listed.nextCursor }), new Headers(), tools, signal())).body);
  assert.deepEqual(next.resources, [{ uri: "lab://b", name: "b" }]);
  const read = resultOf((await answerMcp(legacy("resources/read", { uri: "lab://a" }), new Headers(), tools, signal())).body);
  assert.deepEqual(read.contents, [{ uri: "lab://a", mimeType: "text/plain", text: "alpha" }]);
  const missing = await answerMcp(legacy("resources/read", { uri: "lab://zzz" }), new Headers(), tools, signal());
  assert.equal(errorOf(missing.body).code, RESOURCE_NOT_FOUND);
  const templates = resultOf((await answerMcp(legacy("resources/templates/list"), new Headers(), tools, signal())).body);
  assert.deepEqual(templates.resourceTemplates, [{ uriTemplate: "lab://{name}", name: "lab" }]);

  const modernRead = await answerMcp(modern("resources/read", { uri: "lab://a" }), modernHeaders("resources/read", "lab://a"), tools, signal());
  assert.equal(resultOf(modernRead.body).resultType, "complete");
  assert.equal(typeof resultOf(modernRead.body).ttlMs, "number");
  assert.equal(resultOf(modernRead.body).cacheScope, "private");
  const modernMissing = await answerMcp(
    modern("resources/read", { uri: "lab://zzz" }),
    modernHeaders("resources/read", "lab://zzz"),
    tools,
    signal(),
  );
  assert.equal(errorOf(modernMissing.body).code, INVALID_PARAMS);
  const modernList = await answerMcp(modern("prompts/list"), modernHeaders("prompts/list"), tools, signal());
  assert.equal(resultOf(modernList.body).cacheScope, "private");

  const prompt = resultOf(
    (
      await answerMcp(
        legacy("prompts/get", { name: "greet", arguments: { who: "Ada" } }),
        new Headers({ "MCP-Protocol-Version": "2025-03-26" }),
        tools,
        signal(),
      )
    ).body,
  );
  assert.deepEqual(prompt.messages, [
    { role: "user", content: { type: "text", text: "Hello Ada" } },
    { role: "user", content: { type: "text", text: "[resource link: a lab://a]" } },
  ]);
  const completion = resultOf(
    (
      await answerMcp(
        legacy("completion/complete", { ref: { type: "ref/prompt", name: "greet" }, argument: { name: "who", value: "al" } }),
        new Headers(),
        tools,
        signal(),
      )
    ).body,
  );
  assert.deepEqual(completion.completion, { values: ["alice", "albert"], hasMore: false });
});

test("subscribe and setLevel are legacy methods; ping is gone in the modern era", async () => {
  const tools = labTools();
  assert.deepEqual(resultOf((await answerMcp(legacy("logging/setLevel", { level: "info" }), new Headers(), tools, signal())).body), {});
  assert.equal(
    errorOf((await answerMcp(legacy("logging/setLevel", { level: "loud" }), new Headers(), tools, signal())).body).code,
    INVALID_PARAMS,
  );
  assert.deepEqual(resultOf((await answerMcp(legacy("resources/subscribe", { uri: "lab://a" }), new Headers(), tools, signal())).body), {});
  assert.deepEqual(resultOf((await answerMcp(legacy("ping"), new Headers(), tools, signal())).body), {});
  const ping = await answerMcp(modern("ping"), modernHeaders("ping"), tools, signal());
  assert.equal(ping.status, 404);
  const subscribe = await answerMcp(modern("resources/subscribe", { uri: "lab://a" }), modernHeaders("resources/subscribe"), tools, signal());
  assert.equal(errorOf(subscribe.body).code, -32601);
});

test("Streamable HTTP sessions are minted from 2025-03-26, bound to the caller, and ended by the route", async () => {
  const tools = labTools();
  const old = await post(tools, legacy("initialize", { protocolVersion: "2024-11-05" }));
  assert.equal(old.headers.get("mcp-session-id"), null);
  const init = await post(tools, legacy("initialize", { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } }));
  const session = init.headers.get("mcp-session-id")!;
  assert.ok(session);
  const read = readMcpSession(session, OWNER, "/api/v1/mcp/lab");
  assert.deepEqual(read?.capabilities, { elicitation: {} });
  assert.equal(read?.version, "2025-06-18");
  assert.equal(readMcpSession(session, "key:other", "/api/v1/mcp/lab"), null);
  assert.equal(readMcpSession(session, OWNER, "/api/v1/mcp/other"), null);
  const listed = await post(tools, legacy("tools/list"), { "Mcp-Session-Id": session, Accept: "application/json" });
  assert.equal(listed.status, 200);
  const forged = await post(tools, legacy("tools/list"), { "Mcp-Session-Id": `${session.slice(0, -2)}xx` });
  assert.equal(forged.status, 404);
  const modernIgnores = await post(tools, modern("tools/list"), {
    "Mcp-Session-Id": "whatever",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": "tools/list",
  });
  assert.equal(modernIgnores.status, 200);
});

test("tools/call streams progress over SSE and stops when the client cancels", async () => {
  const seen: Seen = {};
  const tools = labTools(seen);
  const streamed = await post(tools, legacy("tools/call", { name: "echo", arguments: { text: "x" }, _meta: { progressToken: 7 } }));
  assert.match(streamed.headers.get("content-type") ?? "", /text\/event-stream/);
  const messages = await events(streamed);
  assert.equal(messages.at(-1)?.id, 1);

  const progressed = await post(tools, legacy("tools/call", { name: "slow", _meta: { progressToken: "p" } }, 2));
  const reading = events(progressed);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const cancel = await post(tools, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  assert.equal(cancel.status, 202);
  const all = await reading;
  assert.deepEqual(all[0], {
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken: "p", progress: 1, total: 2, message: "half" },
  });
  assert.equal(seen.aborted, true);

  const json = await post(tools, legacy("tools/call", { name: "echo", arguments: { text: "y" } }), { Accept: "application/json" });
  assert.match(json.headers.get("content-type") ?? "", /application\/json/);
});

test("legacy clients answer elicitation on the tool call's own stream", async () => {
  const tools = labTools();
  const init = await post(tools, legacy("initialize", { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } }));
  const session = init.headers.get("mcp-session-id")!;
  const res = await post(tools, legacy("tools/call", { name: "confirm" }, 9), {
    "Mcp-Session-Id": session,
    "MCP-Protocol-Version": "2025-06-18",
  });
  const reader = sseEvents(res.body!, { total: 1 << 20, event: 1 << 20 });
  let asked: JsonMap | null = null;
  for await (const event of reader) {
    if (!event.data.trim()) continue;
    const message = JSON.parse(event.data) as JsonMap;
    if (message.method === "elicitation/create") {
      asked = message;
      assert.equal((message.params as JsonMap).mode, undefined);
      const reply = await post(
        tools,
        { jsonrpc: "2.0", id: message.id, result: { action: "accept", content: {} } },
        { "Mcp-Session-Id": session, "MCP-Protocol-Version": "2025-06-18" },
      );
      assert.equal(reply.status, 202);
      continue;
    }
    assert.equal(message.id, 9);
    assert.equal(((resultOf(message).content as JsonMap[])[0] as JsonMap).text, "answer accept");
  }
  assert.ok(asked);
});

test("modern clients get input_required with signed state and retry with their answers", async () => {
  const tools = labTools();
  const meta = { ...META, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
  const headers = {
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": "tools/call",
    "Mcp-Name": "confirm",
    Accept: "application/json",
  };
  const first = (await (await post(tools, modern("tools/call", { name: "confirm", arguments: {} }, 1, meta), headers)).json()) as JsonMap;
  const pending = resultOf(first);
  assert.equal(pending.resultType, "input_required");
  assert.equal(((pending.inputRequests as JsonMap).confirm as JsonMap).method, "elicitation/create");
  const state = pending.requestState as string;
  const retry = { name: "confirm", arguments: {}, inputResponses: { confirm: { action: "accept" } }, requestState: state };
  const done = resultOf(await (await post(tools, modern("tools/call", retry, 2, meta), headers)).json());
  assert.equal(done.resultType, "complete");
  assert.equal(((done.content as JsonMap[])[0] as JsonMap).text, "answer accept");
  const tampered = resultOf(await (await post(tools, modern("tools/call", { ...retry, requestState: `${state}x` }, 3, meta), headers)).json());
  assert.equal(tampered.resultType, "input_required");
  const foreign = signRequestState("key:someone-else", "tools/call", { name: "confirm", arguments: {} })!;
  const stolen = resultOf(await (await post(tools, modern("tools/call", { ...retry, requestState: foreign }, 4, meta), headers)).json());
  assert.equal(stolen.resultType, "input_required");
  const noCapability = resultOf(await (await post(tools, modern("tools/call", { name: "confirm", arguments: {} }, 5), headers)).json());
  assert.equal(((noCapability.content as JsonMap[])[0] as JsonMap).text, "answer none");
});

test("request state is bound to owner, method, arguments, and time", () => {
  const token = signRequestState("key:a", "tools/call", { name: "x", arguments: { id: 1 } }, { done: { action: "accept" } }, 1_000)!;
  assert.deepEqual(openRequestState(token, "key:a", "tools/call", { name: "x", arguments: { id: 1 } }, 2_000), { done: { action: "accept" } });
  assert.equal(openRequestState(token, "key:a", "tools/call", { name: "x", arguments: { id: 2 } }, 2_000), null);
  assert.equal(openRequestState(token, "key:a", "prompts/get", { name: "x", arguments: { id: 1 } }, 2_000), null);
  assert.equal(openRequestState(token, "key:a", "tools/call", { name: "x", arguments: { id: 1 } }, 1_000 + 11 * 60_000), null);
});

test("subscriptions/listen acknowledges the filter and tags notifications", async () => {
  const tools = labTools();
  const abort = new AbortController();
  const res = await post(
    tools,
    modern(
      "subscriptions/listen",
      { notifications: { toolsListChanged: true, promptsListChanged: true, resourceSubscriptions: ["lab://a"] } },
      42,
    ),
    { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION, "Mcp-Method": "subscriptions/listen" },
    abort.signal,
  );
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = sseEvents(res.body!, { total: 1 << 20, event: 1 << 20 });
  for await (const event of reader) {
    if (!event.data.trim()) continue;
    const message = JSON.parse(event.data) as JsonMap;
    assert.equal(message.method, "notifications/subscriptions/acknowledged");
    assert.deepEqual(message.params, {
      _meta: { "io.modelcontextprotocol/subscriptionId": 42 },
      notifications: { toolsListChanged: true, resourceSubscriptions: ["lab://a"] },
    });
    break;
  }
  abort.abort();
});

test("list watches notice changed tools and updated resources", async () => {
  let version = 1;
  const tools: McpEndpointTools = {
    ...labTools(),
    async list() {
      return [{ name: `tool_v${version}`, inputSchema: { type: "object" } }];
    },
    features: async () => ({
      resources: { ...features().resources!, versions: async (uris) => new Map(uris.map((uri) => [uri, String(version)])) },
    }),
  };
  const abort = new AbortController();
  const seen: string[] = [];
  watchMcpLists({
    signal: abort.signal,
    reload: async () => tools,
    filter: () => ({ toolsListChanged: true, resourceSubscriptions: ["lab://a"] }),
    notify: (method, params) => {
      seen.push(`${method}${params.uri ? ` ${String(params.uri)}` : ""}`);
      return true;
    },
    close: () => abort.abort(),
    pollMs: 20,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  version = 2;
  await new Promise((resolve) => setTimeout(resolve, 120));
  abort.abort();
  assert.deepEqual([...new Set(seen)], ["notifications/tools/list_changed", "notifications/resources/updated lab://a"]);
});

test("knowledge resource URIs parse strictly", () => {
  assert.deepEqual(parseKbUri("llmhub-kb://vs_1/file-abc"), { kind: "document", storeId: "vs_1", fileId: "file-abc" });
  assert.deepEqual(parseKbUri("llmhub-kb://vs_1/search?q=refund%20policy"), { kind: "search", storeId: "vs_1", query: "refund policy" });
  assert.equal(parseKbUri("llmhub-kb://vs_1/search"), null);
  assert.equal(parseKbUri("llmhub-kb://user:pw@vs_1/file-abc"), null);
  assert.equal(parseKbUri("llmhub-kb://vs_1/a/b"), null);
  assert.equal(parseKbUri("https://vs_1/file-abc"), null);
});

test("proxied upstream values never carry the server's secret", () => {
  const secret = "s3cr3t-token-value";
  assert.deepEqual(scrubSecrets({ uri: `https://api.test/x?key=${secret}`, list: [secret] }, [secret]), {
    uri: "https://api.test/x?key=redacted",
    list: ["redacted"],
  });
  assert.deepEqual(scrubSecrets({ a: 1 }, []), { a: 1 });
});

test("relay hooks forward upstream progress and logs to the caller", () => {
  const progress: unknown[] = [];
  const logs: unknown[] = [];
  const context: McpCallContext = {
    protocolVersion: "2025-06-18",
    clientCapabilities: {},
    elicitation: null,
    reportsProgress: true,
    canElicit: () => false,
    progress: (...args) => progress.push(args),
    log: (...args) => logs.push(args),
    elicit: async () => null,
  };
  const hooks = relayHooks(context)!;
  hooks.onNotification?.({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken: hooks.progressToken, progress: 3, total: 4 },
  });
  hooks.onNotification?.({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "foreign", progress: 9 } });
  hooks.onNotification?.({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hello" } });
  assert.deepEqual(progress, [[3, 4, undefined]]);
  assert.deepEqual(logs, [["info", "hello", undefined]]);
});

function modernUpstream(): { fetch: McpFetch; calls: JsonMap[] } {
  const calls: JsonMap[] = [];
  const fetch: McpFetch = async (url, init) => {
    const body = JSON.parse(init.body ?? "{}") as JsonMap;
    calls.push(body);
    const params = (body.params as JsonMap) ?? {};
    const reply = (result: JsonMap) => Response.json({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", ...result } });
    if (body.method === "server/discover")
      return reply({ supportedVersions: [MCP_PROTOCOL_VERSION], capabilities: { tools: {}, resources: {}, prompts: {} } });
    if (body.method === "resources/list") return reply({ resources: [{ uri: "up://1", name: "one" }], nextCursor: "c2" });
    if (body.method === "tools/call" && !params.inputResponses) {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          resultType: "input_required",
          inputRequests: { ok: { method: "elicitation/create", params: { message: "Sure?" } } },
          requestState: "up-state",
        },
      });
    }
    if (body.method === "tools/call") {
      return reply({ content: [{ type: "text", text: `${JSON.stringify(params.inputResponses)} ${String(params.requestState)}` }] });
    }
    return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "nope" } }, { status: 404 });
  };
  return { fetch, calls };
}

test("the hub client reads capabilities, lists resources, and completes multi round-trip calls", async () => {
  const upstream = modernUpstream();
  const client = new McpClient({ url: "https://up.test/mcp", fetch: upstream.fetch });
  assert.deepEqual(await client.describe(), { tools: {}, resources: {}, prompts: {} });
  const page = await client.rpc("resources/list", {});
  assert.deepEqual(page.resources, [{ uri: "up://1", name: "one" }]);
  assert.equal(page.nextCursor, "c2");
  const answered = await client.callTool("act", {}, undefined, undefined, { onInputRequired: async () => ({ ok: { action: "accept" } }) });
  assert.equal(answered.text, '{"ok":{"action":"accept"}} up-state');
  await assert.rejects(client.callTool("act", {}), /MCP_INPUT_REQUIRED/);
});
