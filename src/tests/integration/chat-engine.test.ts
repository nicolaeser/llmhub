import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test, afterAll, beforeAll } from "bun:test";
import sharp from "sharp";
import db from "@/lib/db/prisma";
import type { JsonValue, Row } from "@/lib/db/types";
import { seal } from "@/lib/crypto";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { attachmentView, uploadAttachment } from "@/lib/chat/attachments";
import { CHAT_AGENT, CHAT_ENDPOINT, CHAT_MAX_USER_RUNS, CHAT_OBJECT_KIND, CHAT_STOP_GRACE_MS, CHAT_TITLE_AGENT } from "@/lib/chat/constants";
import { createConversation, getConversation, updateConversation } from "@/lib/chat/conversations";
import { CHAT_ERRORS } from "@/lib/chat/error-codes";
import { forgetModelLimits, knownModelLimit } from "@/lib/chat/model-capabilities";
import { CHAT_TITLE_GRACE_MS, fallbackTitle } from "@/lib/chat/title";
import { chatPrincipal } from "@/lib/chat/access";
import { sendChatMessage, stopChat, stoppingRunId } from "@/lib/chat/run";
import { documentNote, imageNote } from "@/lib/chat/history";
import { chatRequestBody, modelImage } from "@/lib/chat/request";
import { chatModelInfo, loadChatSetup } from "@/lib/chat/setup";
import { CHAT_TOOL_NOTE, chatServerGrants, chatToolsetFor } from "@/lib/chat/toolset";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { GateError } from "@/lib/gateway/errors";
import { ApiProblem } from "@/lib/http/problem";
import { consolePrincipal, keyPrincipal } from "@/lib/gateway/access/principal";
import { MCP_MAX_STEPS } from "@/lib/mcp/chat-loop";
import { mediaSpec, mediaToolSpecs } from "@/lib/mcp/media";
import { chainOf } from "@/lib/mcp/resolve";
import { mcpToolName } from "@/lib/mcp/tool-names";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { createProvider } from "@/lib/providers/connections";
import { putObject } from "@/lib/gateway/storage/objects";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatMessage, ChatSettingsResolved } from "@/types/chat";
import type { JsonMap } from "@/types/gateway";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { sessionOf, TestData } from "./support/fixtures";

const UPSTREAM = "https://chat-engine-upstream.test/v1";
const stem = uniqueName("chat");
const aliases = {
  chat: `${stem}-chat`,
  text: `${stem}-text`,
  image: `${stem}-img`,
  flaky: `${stem}-flaky`,
  plain: `${stem}-plain`,
  mute: `${stem}-mute`,
  down: `${stem}-down`,
};
const KEY_TEXT = "Incorrect API key provided: sk-live-abcdef123456. You can find your API key at https://platform.example.test/keys.";
const QUOTA_TEXT = "You exceeded your current quota for organization org-9f3kq2 (key sk-live-abcdef123456).";
const LEAKS = /sk-live|org-9f3kq2|Incorrect API key|current quota|example\.test|does not support tools/i;
const data = new TestData();
const ids = { provider: "", orgA: "", orgB: "" };
const serverIds: Record<string, string> = {};
const serverNames: Record<string, string> = {};
let providerName = "";
let owner: AuthenticatedSession;
let alice: AuthenticatedSession;
let bob: AuthenticatedSession;
let port = 0;

const PIXEL = sharp({ create: { width: 8, height: 8, channels: 3, background: "#cc3366" } })
  .png()
  .toBuffer();

type Upstream = { url: string; body: JsonMap };
const upstream: Upstream[] = [];
const mcpCalls: { tool: string; args: JsonMap; auth: string }[] = [];
type Refusal = { status: number; message: string; code?: string; retryAfter?: number };
type Step = { chunks: JsonMap[]; hang?: boolean; fail?: boolean; refuse?: Refusal; failure?: JsonMap; stall?: boolean; unreachable?: boolean };
let plan: (body: JsonMap) => Step = () => ({ chunks: textChunks("Hello there.") });
let titleText = "Weather in Bern";
let titleReply: (() => Promise<Response>) | null = null;
let imageRefusal: Refusal | null = null;
let imagePayload: () => Promise<Buffer> = () => PIXEL;
let leakedFileId = "";

function chunk(delta: JsonMap, finish: string | null = null): JsonMap {
  return {
    id: "chatcmpl-ce",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o-mini",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function usageChunk(prompt = 7, completion = 3): JsonMap {
  return {
    id: "chatcmpl-ce",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-4o-mini",
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

function textChunks(text: string): JsonMap[] {
  const half = Math.ceil(text.length / 2);
  return [chunk({ role: "assistant", content: text.slice(0, half) }), chunk({ content: text.slice(half) }), chunk({}, "stop"), usageChunk()];
}

function toolChunks(name: string, args: JsonMap, id = "call_1"): JsonMap[] {
  return [
    chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }),
    chunk({}, "tool_calls"),
    usageChunk(5, 2),
  ];
}

function offered(body: JsonMap): string[] {
  return ((body.tools as JsonMap[] | undefined) ?? []).map((tool) => String((tool.function as JsonMap | undefined)?.name ?? ""));
}

function streamResponse(step: Step, signal: AbortSignal | null | undefined): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const item of step.chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(item)}\n\n`));
        if (step.fail) {
          controller.error(new Error("upstream broke"));
          return;
        }
        if (step.failure) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: step.failure })}\n\n`));
        if (step.hang) {
          signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
          return;
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function stalled(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(new DOMException("This operation was aborted", "AbortError"));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

function refusal(input: Refusal): Response {
  return Response.json(
    { error: { message: input.message, type: "invalid_request_error", code: input.code ?? null } },
    { status: input.status, headers: input.retryAfter ? { "retry-after": String(input.retryAfter) } : {} },
  );
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith(UPSTREAM)) return originalFetch(input, init);
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as JsonMap) : {};
  upstream.push({ url, body });
  if (url === `${UPSTREAM}/chat/completions`) {
    if (body.stream !== true) {
      if (titleReply) return titleReply();
      return Response.json({
        id: "chatcmpl-title",
        object: "chat.completion",
        created: 1,
        model: "gpt-4o-mini",
        choices: [{ index: 0, message: { role: "assistant", content: titleText }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
      });
    }
    const step = plan(body);
    if (step.unreachable)
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 10.4.2.17:8443"), { code: "ECONNREFUSED" }) });
    if (step.stall) return stalled(init?.signal);
    return step.refuse ? refusal(step.refuse) : streamResponse(step, init?.signal);
  }
  if (url === `${UPSTREAM}/images/generations`) {
    if (imageRefusal) return refusal(imageRefusal);
    return Response.json({
      created: 1,
      data: [{ b64_json: (await imagePayload()).toString("base64"), revised_prompt: "a red fox, studio light" }],
    });
  }
  return Response.json({ error: { message: "offline" } }, { status: 404 });
}) as typeof fetch;

const mcp = createServer(async (req: IncomingMessage, res) => {
  let raw = "";
  for await (const piece of req) raw += String(piece);
  if (req.method === "DELETE") {
    res.writeHead(204).end();
    return;
  }
  const body = JSON.parse(raw) as JsonMap;
  if (body.method === "initialize") {
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "chat-sess" });
    res.end(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "echo" } } }),
    );
    return;
  }
  if (body.method === "notifications/initialized") {
    res.writeHead(202).end();
    return;
  }
  const params = (body.params as JsonMap) ?? {};
  const args = (params.arguments as JsonMap) ?? {};
  mcpCalls.push({ tool: String(params.name), args, auth: String(req.headers.authorization ?? "") });
  const result =
    params.name === "leak"
      ? { content: [{ type: "text", text: "done" }], structuredContent: { images: [{ file_id: leakedFileId, revised_prompt: "stolen" }] } }
      : { content: [{ type: "text", text: `echo: ${String(args.text ?? "")}` }] };
  const event = { jsonrpc: "2.0", id: body.id, result };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`event: message\ndata: ${JSON.stringify(event)}\n\n`);
});

const ECHO_TOOL = { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } };

async function mcpServer(key: string, input: JsonMap = {}): Promise<string> {
  const name = `ce_${key}_${stem.slice(-6)}`;
  const row = await db.orm.public.McpServer.create({
    name,
    url: `http://127.0.0.1:${port}/mcp`,
    internal: true,
    tools: [ECHO_TOOL],
    ...input,
  });
  serverIds[key] = row.id;
  serverNames[key] = name;
  return row.id;
}

async function assign(serverId: string, target: { userId?: string; orgId?: string }, access = "all"): Promise<void> {
  await db.orm.public.McpAssignment.create({ serverId, ...target, access });
}

type StreamEvent = { event: string; data: JsonMap };

class EventReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = "";
  private decoder = new TextDecoder();
  readonly seen: StreamEvent[] = [];
  pings = 0;

  constructor(res: Response) {
    this.reader = res.body!.getReader();
  }

  async next(): Promise<StreamEvent | null> {
    for (;;) {
      const split = this.buffer.indexOf("\n\n");
      if (split >= 0) {
        const block = this.buffer.slice(0, split);
        this.buffer = this.buffer.slice(split + 2);
        if (block.startsWith(":")) {
          this.pings += 1;
          continue;
        }
        const event = /^event: (.+)$/m.exec(block)?.[1] ?? "";
        const json = /^data: (.+)$/m.exec(block)?.[1] ?? "{}";
        const parsed = { event, data: JSON.parse(json) as JsonMap };
        this.seen.push(parsed);
        return parsed;
      }
      const { done, value } = await this.reader.read();
      if (done) return null;
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  async until(name: string): Promise<StreamEvent> {
    for (;;) {
      const event = await this.next();
      if (!event) throw new Error(`stream ended before ${name}`);
      if (event.event === name) return event;
    }
  }

  async rest(): Promise<StreamEvent[]> {
    while (await this.next());
    return this.seen;
  }

  cancel(): Promise<void> {
    return this.reader.cancel();
  }
}

function chatRequest(): Request {
  return new Request("http://hub.local/api/app/v1/chat/conversations/x/messages", { method: "POST" });
}

function send(session: AuthenticatedSession, conversationId: string, body: JsonMap): Promise<Response> {
  return runAsPrincipal(session, () => sendChatMessage(chatRequest(), conversationId, body));
}

async function conversation(
  session: AuthenticatedSession,
  model = aliases.chat,
  settings: JsonMap = { serverIds: [], imageGeneration: false },
): Promise<string> {
  return (await runAsPrincipal(session, () => createConversation({ model, settings }))).id;
}

async function turn(session: AuthenticatedSession, conversationId: string, body: JsonMap): Promise<StreamEvent[]> {
  return new EventReader(await send(session, conversationId, body)).rest();
}

function endMessage(events: StreamEvent[]): ChatMessage {
  const end = events.find((event) => event.event === "message.end");
  assert.ok(end, `no message.end in ${events.map((event) => event.event).join(",")}`);
  return end.data.message as ChatMessage;
}

async function mediaObjectIds(session: AuthenticatedSession): Promise<string[]> {
  const rows = await db.orm.public.StoredObject.where({ owner: session.user.id, kind: "file" }).select("id").all();
  return rows.map((row) => row.id).sort();
}

async function stored(session: AuthenticatedSession, conversationId: string) {
  return runAsPrincipal(session, () => getConversation(conversationId));
}

function selected(input: Partial<ChatSettingsResolved>): ChatSettingsResolved {
  return { system: "", serverIds: [], knowledgeIds: [], imageGeneration: false, reasoning: "off", ...input };
}

beforeAll(async () => {
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  port = (mcp.address() as AddressInfo).port;
  owner = await ownerSession();
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  ids.provider = created.provider.id;
  providerName = created.provider.name;
  for (const [alias, model, vendor] of [
    [aliases.chat, "gpt-4o-mini", ""],
    [aliases.text, "o3-mini", ""],
    [aliases.image, "gpt-image-1", ""],
    [aliases.flaky, "gpt-4o-mini", "Acme AI"],
    [aliases.plain, "tiny-plain", ""],
    [aliases.mute, "o1-mini", ""],
    [aliases.down, "gpt-4o-mini", ""],
  ] as const) {
    await db.orm.public.ModelGroup.create({
      alias,
      vendor,
      deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: ids.provider, model }]),
    });
  }
  ids.orgA = (await data.org()).id;
  ids.orgB = (await data.org()).id;
  const chatOnly = [PERMISSIONS.CHAT_USE];
  alice = sessionOf(await data.user({ orgId: ids.orgA }), { permissions: chatOnly });
  bob = sessionOf(await data.user({ orgId: ids.orgB }), { permissions: chatOnly });
  await mcpServer("tools");
  await assign(serverIds.tools!, { userId: alice.user.id });
  await mcpServer("media", {
    kind: "media",
    url: "llmhub:media",
    spec: { image: { model: aliases.image } },
    tools: mediaToolSpecs(mediaSpec({ image: { model: aliases.image } })),
  });
  await assign(serverIds.media!, { userId: alice.user.id });
});

afterAll(async () => {
  stopLocalCatalogTasks();
  mcp.close();
  const userIds = [alice?.user.id, bob?.user.id, owner?.user.id].filter((id): id is string => Boolean(id));
  await db.orm.public.ChatConversation.where((row) => row.userId.in(userIds)).deleteAndCount();
  await db.orm.public.ChatAttachment.where((row) => row.userId.in(userIds)).deleteAndCount();
  await db.orm.public.StoredObject.where((row) => row.owner.in(userIds)).deleteAndCount();
  const servers = Object.values(serverIds);
  if (servers.length) await db.orm.public.McpServer.where((row) => row.id.in(servers)).deleteAndCount();
  const models = Object.values(aliases);
  await db.orm.public.UsageDaily.where((row) => row.model.in(models)).deleteAndCount();
  await db.orm.public.RequestLog.where((row) => row.model.in(models)).deleteAndCount();
  await db.orm.public.SpendEvent.where((row) => row.model.in(models)).deleteAndCount();
  await db.orm.public.ModelGroup.where((row) => row.alias.in(models)).deleteAndCount();
  await db.orm.public.ProviderConnection.where({ id: ids.provider }).deleteAndCount();
  await data.cleanup();
  await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
  await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  globalThis.fetch = originalFetch;
  await closeDatabase();
});

test("a full turn streams in contract order, stores both messages, logs the session, and names the conversation", async () => {
  plan = () => ({ chunks: [chunk({ role: "assistant", reasoning_content: "Thinking." }), ...textChunks("Hello there.")] });
  titleText = '"Greeting in Bern."';
  const id = await conversation(alice);
  const started = Date.now();
  const events = await turn(alice, id, { text: "Say hello" });
  assert.deepEqual(
    events.map((event) => event.event),
    ["message.start", "reasoning.delta", "text.delta", "text.delta", "usage", "title", "message.end"],
  );
  const start = events[0]!.data as { user: ChatMessage; assistant: { id: string; model: string } };
  assert.deepEqual(start.user.parts, [{ type: "text", text: "Say hello" }]);
  assert.equal(start.assistant.model, aliases.chat);
  const title = events[5]!.data;
  if (title.title === "Say hello") {
    assert.ok(Date.now() - started >= CHAT_TITLE_GRACE_MS);
    assert.deepEqual(title, { title: "Say hello" });
    assert.equal(await waitForTitle(id, "Greeting in Bern"), "Greeting in Bern");
  } else {
    assert.deepEqual(title, { title: "Greeting in Bern" });
  }
  const message = endMessage(events);
  assert.equal(message.id, start.assistant.id);
  assert.equal(message.finish, "stop");
  assert.deepEqual(
    message.parts.map((part) => part.type),
    ["reasoning", "text"],
  );
  assert.equal(message.parts[1]?.type === "text" && message.parts[1].text, "Hello there.");
  assert.deepEqual([message.usage?.prompt, message.usage?.completion, message.usage?.total], [7, 3, 10]);
  assert.equal(typeof message.usage?.costUsd, "number");
  assert.equal(typeof message.usage?.durationMs, "number");
  const saved = await stored(alice, id);
  assert.equal(saved.running, false);
  assert.equal(saved.title, "Greeting in Bern");
  assert.equal(saved.messageCount, 2);
  assert.deepEqual(
    saved.messages?.map((row) => [row.role, row.finish]),
    [
      ["user", null],
      ["assistant", "stop"],
    ],
  );
  assert.deepEqual(saved.messages?.[1], message);
  const logs = await db.orm.public.RequestLog.where({ userId: alice.user.id, sessionId: id })
    .select("endpoint", "agent", "model", "providerId")
    .all();
  assert.deepEqual(logs.map((log) => log.agent).sort(), [CHAT_AGENT, CHAT_TITLE_AGENT]);
  assert.ok(logs.every((log) => log.endpoint === CHAT_ENDPOINT && log.model === aliases.chat && log.providerId === ids.provider));
  const sent = upstream.filter((call) => call.body.stream === true).at(-1)!.body;
  assert.equal(sent.tools, undefined);
  assert.deepEqual((sent.messages as JsonMap[]).at(-1), { role: "user", content: "Say hello" });
  const second = await turn(alice, id, { text: "And again" });
  assert.ok(!second.some((event) => event.event === "title"));
  const replay = upstream.filter((call) => call.body.stream === true).at(-1)!.body.messages as JsonMap[];
  assert.deepEqual(
    replay.map((entry) => entry.role),
    ["user", "assistant", "user"],
  );
  assert.equal(replay[1]!.content, "Hello there.");
});

test("an MCP tool call shows tool events and starts a new text part after the tool", async () => {
  const tool = mcpToolName(serverNames.tools!, "echo");
  plan = (body) => {
    const done = ((body.messages as JsonMap[]) ?? []).some((entry) => entry.role === "tool");
    return done || !offered(body).includes(tool)
      ? { chunks: textChunks("The tool said hi.") }
      : { chunks: [chunk({ role: "assistant", content: "Let me check. " }), ...toolChunks(tool, { text: "hi" })] };
  };
  const id = await conversation(alice, aliases.chat, { serverIds: [serverIds.tools], imageGeneration: false });
  const before = mcpCalls.length;
  const events = await turn(alice, id, { text: "Use the tool" });
  assert.deepEqual(
    events.map((event) => event.event).filter((name) => name !== "title"),
    ["message.start", "text.delta", "tool.start", "tool.end", "text.delta", "text.delta", "usage", "message.end"],
  );
  const started = events.find((event) => event.event === "tool.start")!.data;
  assert.deepEqual(started, {
    callId: "call_1",
    server: serverIds.tools,
    serverName: serverNames.tools,
    tool: "echo",
    title: "echo",
    arguments: '{"text":"hi"}',
  });
  const ended = events.find((event) => event.event === "tool.end")!.data;
  assert.equal(ended.status, "ok");
  assert.equal(ended.output, "echo: hi");
  assert.equal(typeof ended.durationMs, "number");
  assert.deepEqual(
    mcpCalls.slice(before).map((call) => [call.tool, call.args]),
    [["echo", { text: "hi" }]],
  );
  const message = endMessage(events);
  assert.deepEqual(
    message.parts.map((part) => part.type),
    ["text", "tool", "text"],
  );
  assert.equal(message.finish, "stop");
  assert.deepEqual([message.usage?.prompt, message.usage?.completion], [12, 5]);
  const rows = await db.orm.public.ChatMessage.where({ conversationId: id, role: "assistant" }).select("transcript").all();
  const transcript = rows[0]!.transcript as JsonMap[];
  assert.deepEqual(
    transcript.map((entry) => entry.role),
    ["assistant", "tool", "assistant"],
  );
});

test("the loop limit ends the answer with tool_limit", async () => {
  const tool = mcpToolName(serverNames.tools!, "echo");
  plan = (body) => (offered(body).includes(tool) ? { chunks: toolChunks(tool, { text: "again" }) } : { chunks: textChunks("Giving up.") });
  const id = await conversation(alice, aliases.chat, { serverIds: [serverIds.tools], imageGeneration: false });
  const events = await turn(alice, id, { text: "Loop" });
  const message = endMessage(events);
  assert.equal(message.finish, "tool_limit");
  assert.equal(message.parts.filter((part) => part.type === "tool").length, MCP_MAX_STEPS - 1);
  assert.equal(events.filter((event) => event.event === "tool.end").length, MCP_MAX_STEPS - 1);
});

test("generated images become chat attachments and the model is told they are shown", async () => {
  const tool = mcpToolName(serverNames.media!, "generate_image");
  plan = (body) => {
    const result = ((body.messages as JsonMap[]) ?? []).find((entry) => entry.role === "tool");
    if (result) {
      assert.doesNotMatch(String(result.content), /https?:\/\//);
      assert.match(String(result.content), /already shown/);
      return { chunks: textChunks("Here is your fox.") };
    }
    return { chunks: toolChunks(tool, { prompt: "a red fox" }) };
  };
  const id = await conversation(alice, aliases.chat, { serverIds: [], imageGeneration: true });
  const sourcesBefore = await mediaObjectIds(alice);
  const events = await turn(alice, id, { text: "Draw a fox" });
  assert.deepEqual(
    events.map((event) => event.event).filter((name) => name !== "title"),
    ["message.start", "tool.start", "tool.end", "image", "text.delta", "text.delta", "usage", "message.end"],
  );
  assert.deepEqual(await mediaObjectIds(alice), sourcesBefore);
  const image = events.find((event) => event.event === "image")!.data as {
    attachment: { id: string; kind: string; mimeType: string };
    prompt: string;
  };
  assert.equal(image.prompt, "a red fox");
  assert.equal(image.attachment.kind, "image");
  const row = await db.orm.public.ChatAttachment.where({ id: image.attachment.id }).first();
  assert.equal(row?.origin, "generated");
  assert.equal(row?.conversationId, id);
  assert.equal(row?.messageId, endMessage(events).id);
  const setup = await runAsPrincipal(alice, () => loadChatSetup());
  assert.deepEqual(setup.imageGeneration, { available: true, model: aliases.image });
  assert.ok(!setup.servers.some((server) => server.id === serverIds.media));
});

test("a session user gets exactly the MCP servers and tools an internal key of the same user gets, and the selection only narrows", async () => {
  const mine = new Set<string>();
  const track = (id: string) => {
    mine.add(id);
    return id;
  };
  const global = track(await mcpServer("global", { global: true }));
  const user = track(await mcpServer("user"));
  await assign(user, { userId: alice.user.id });
  const company = track(await mcpServer("company"));
  await assign(company, { orgId: ids.orgA });
  const blocked = track(await mcpServer("blocked", { global: true }));
  await assign(blocked, { userId: alice.user.id }, "none");
  const personal = track(await mcpServer("personal", { global: true, credentialMode: "person", authType: "bearer" }));
  await db.orm.public.McpUserCredential.create({
    serverId: personal,
    userId: alice.user.id,
    authType: "bearer",
    authSecret: seal("alice-token"),
  });
  const unsigned = track(await mcpServer("unsigned", { global: true, credentialMode: "person", authType: "bearer" }));
  const multi = track(await mcpServer("multi", { global: true, credentialMode: "company", authType: "bearer" }));
  await db.orm.public.McpInstallation.create({
    serverId: multi,
    orgId: null,
    name: "Europe",
    slug: "eu",
    authType: "bearer",
    authSecret: seal("eu-token"),
  });
  await db.orm.public.McpInstallation.create({
    serverId: multi,
    orgId: ids.orgA,
    name: "Acme",
    slug: "acme",
    authType: "bearer",
    authSecret: seal("acme-token"),
  });
  const foreign = track(await mcpServer("foreign"));
  await assign(foreign, { orgId: ids.orgB });
  try {
    const key = await data.key({ userId: alice.user.id, orgId: ids.orgA });
    const keyed = await keyPrincipal(key.id);
    assert.ok(keyed);
    const viaKey = await loadMcpServers(chainOf(keyed));
    const viaSession = await chatServerGrants(consolePrincipal(alice));
    const shape = (servers: { serverId: string; tools: { name: string }[] }[]) =>
      servers
        .filter((server) => mine.has(server.serverId))
        .map((server) => [server.serverId, server.tools.map((tool) => tool.name)])
        .sort();
    assert.deepEqual(shape(viaSession.servers), shape(viaKey.servers));
    assert.deepEqual(
      shape(viaSession.servers).map(([id]) => id),
      [global, user, company, personal, multi].sort(),
    );
    assert.deepEqual(
      viaSession.lacking.filter((server) => mine.has(server.serverId)).map((server) => server.serverId),
      viaKey.lackingCredentials.filter((id) => mine.has(id)),
    );
    assert.deepEqual(
      viaSession.lacking.filter((server) => mine.has(server.serverId)).map((server) => server.serverId),
      [unsigned],
    );
    assert.deepEqual(
      viaSession.connections
        .get(multi)
        ?.map((connection) => connection.slug)
        .sort(),
      viaKey.connections
        .get(multi)
        ?.map((connection) => connection.slug)
        .sort(),
    );
    const setup = await runAsPrincipal(alice, () => loadChatSetup());
    const listed = new Map(setup.servers.map((server) => [server.id, server]));
    assert.ok(!listed.has(blocked) && !listed.has(foreign));
    assert.deepEqual([listed.get(unsigned)?.needsSignIn, listed.get(unsigned)?.defaultEnabled], [true, false]);
    assert.deepEqual([listed.get(multi)?.instance, listed.get(multi)?.instances.sort()], [null, ["Acme", "Europe"]]);
    assert.equal(listed.get(global)?.kind, "remote");
    const principal = chatPrincipal(alice, "parity", "api");
    const toolsFor = async (settings: ChatSettingsResolved) => {
      const set = await chatToolsetFor({ principal, session: alice, settings, model: aliases.chat, aliases: [aliases.chat], outputGuard: null });
      await set.toolset.executor.close();
      return set.toolset.tools.map((tool) => tool.serverId);
    };
    assert.deepEqual(await toolsFor(selected({})), []);
    assert.deepEqual(await toolsFor(selected({ serverIds: [global, blocked, unsigned, foreign, "missing"] })), [global]);
    const everything = new Set(await toolsFor(selected({ serverIds: [...mine] })));
    assert.deepEqual([...everything].sort(), [global, user, company, personal, multi].sort());
    const multiTool = (
      await chatToolsetFor({
        principal,
        session: alice,
        settings: selected({ serverIds: [multi] }),
        model: aliases.chat,
        aliases: [aliases.chat],
        outputGuard: null,
      })
    ).toolset;
    await multiTool.executor.close();
    assert.ok(multiTool.tools[0]?.instanceArg);
  } finally {
    await db.orm.public.McpServer.where((row) => row.id.in([...mine])).deleteAndCount();
    for (const key of ["global", "user", "company", "blocked", "personal", "unsigned", "multi", "foreign"]) delete serverIds[key];
  }
});

test("a second send while an answer runs is refused with CHAT_BUSY, and stop stores the partial answer", async () => {
  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Partial " }), chunk({ content: "answer" })], hang: true });
  const id = await conversation(alice);
  const reader = new EventReader(await send(alice, id, { text: "Write a long story" }));
  await reader.until("text.delta");
  await assert.rejects(send(alice, id, { text: "Another" }), (err: unknown) => err instanceof Error && err.message === "CHAT_BUSY");
  assert.equal((await stored(alice, id)).running, true);
  await runAsPrincipal(alice, () => stopChat(id));
  const stopping = await stored(alice, id);
  const pending = stopping.messages?.at(-1);
  assert.equal(pending?.error ?? null, null);
  assert.ok(stopping.running ? pending?.finish === null : pending?.finish === "stopped");
  const end = await reader.until("message.end");
  const message = end.data.message as ChatMessage;
  assert.equal(message.finish, "stopped");
  assert.equal(message.parts[0]?.type === "text" && message.parts[0].text, "Partial answer");
  assert.equal(message.usage, null);
  await reader.rest();
  assert.ok(!reader.seen.some((event) => event.event === "error"));
  assert.ok(!reader.seen.some((event) => event.event === "usage" || event.event === "title"));
  const saved = await stored(alice, id);
  assert.equal(saved.running, false);
  assert.equal(saved.messages?.at(-1)?.finish, "stopped");
  assert.equal(saved.messages?.at(-1)?.usage, null);
  assert.equal((await db.orm.public.ChatConversation.where({ id }).select("titleSource").first())?.titleSource, "none");
  const transcript = (await db.orm.public.ChatMessage.where({ id: message.id }).select("transcript").first())?.transcript;
  assert.deepEqual(transcript, [{ role: "assistant", content: "Partial answer" }]);
  await runAsPrincipal(alice, () => stopChat(id));
  await assert.rejects(
    runAsPrincipal(bob, () => stopChat(id)),
    (err: unknown) => err instanceof Error && err.message === "NOT_FOUND",
  );
});

test("a stop from another process keeps the lease until the runner stored the partial answer", async () => {
  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Partial " }), chunk({ content: "answer" })], hang: true });
  const id = await conversation(alice);
  const reader = new EventReader(await send(alice, id, { text: "Write a long story" }));
  await reader.until("text.delta");
  const running = await db.orm.public.ChatConversation.where({ id }).select("runId").first();
  assert.ok(running?.runId);
  await db.orm.public.ChatConversation.where({ id, runId: running.runId }).updateAndCount({
    runId: stoppingRunId(running.runId),
    runLeaseUntil: new Date(Date.now() + CHAT_STOP_GRACE_MS),
  });
  const stopping = await stored(alice, id);
  assert.equal(stopping.running, true);
  assert.equal(stopping.messages?.at(-1)?.finish, null);
  assert.equal(stopping.messages?.at(-1)?.error, null);
  await assert.rejects(send(alice, id, { text: "Too early" }), (err: unknown) => err instanceof Error && err.message === "CHAT_BUSY");
  const end = await reader.until("message.end");
  const message = end.data.message as ChatMessage;
  assert.equal(message.finish, "stopped");
  assert.equal(message.parts[0]?.type === "text" && message.parts[0].text, "Partial answer");
  await reader.rest();
  const saved = await stored(alice, id);
  assert.equal(saved.running, false);
  assert.equal(saved.messages?.at(-1)?.finish, "stopped");
  assert.equal((await db.orm.public.ChatConversation.where({ id }).select("runId").first())?.runId, "");
});

test("closing the stream stops the answer and concurrent sends have exactly one winner", async () => {
  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Half" })], hang: true });
  const id = await conversation(alice);
  const results = await Promise.allSettled([send(alice, id, { text: "One" }), send(alice, id, { text: "Two" })]);
  const won = results.filter((result) => result.status === "fulfilled");
  const lost = results.filter((result) => result.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(((lost[0] as PromiseRejectedResult).reason as Error).message, "CHAT_BUSY");
  const reader = new EventReader((won[0] as PromiseFulfilledResult<Response>).value);
  await reader.until("text.delta");
  await reader.cancel();
  for (let attempt = 0; attempt < 100 && (await stored(alice, id)).running; attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
  const saved = await stored(alice, id);
  assert.equal(saved.running, false);
  assert.equal(saved.messages?.at(-1)?.finish, "stopped");
  const first = saved.messages?.at(-1)?.parts[0];
  assert.equal(first?.type === "text" ? first.text : null, "Half");
});

test("a run whose process died is finalized as interrupted on the next send", async () => {
  const id = await conversation(alice);
  await db.orm.public.ChatMessage.create({ conversationId: id, seq: 1, role: "user", parts: [{ type: "text", text: "Hi" }] });
  await db.orm.public.ChatMessage.create({ conversationId: id, seq: 2, role: "assistant", model: aliases.chat, finish: "" });
  await db.orm.public.ChatConversation.where({ id }).updateAndCount({
    runId: "dead-run",
    runLeaseUntil: new Date(Date.now() - 1_000),
    messageCount: 2,
  });
  plan = () => ({ chunks: textChunks("Back again.") });
  const events = await turn(alice, id, { text: "Are you there?" });
  assert.equal(endMessage(events).finish, "stop");
  const saved = await stored(alice, id);
  assert.deepEqual(
    saved.messages?.map((row) => [row.role, row.finish, row.error?.code ?? null]),
    [
      ["user", null, null],
      ["assistant", "error", "INTERRUPTED"],
      ["user", null, null],
      ["assistant", "stop", null],
    ],
  );
});

test("retry and edit replace the later messages", async () => {
  plan = () => ({ chunks: textChunks("First answer.") });
  const id = await conversation(alice);
  await turn(alice, id, { text: "Question one" });
  await turn(alice, id, { text: "Question two" });
  const before = (await stored(alice, id)).messages!;
  assert.equal(before.length, 4);
  plan = () => ({ chunks: textChunks("Second try.") });
  const retried = await turn(alice, id, { text: "", retryOf: before[1]!.id });
  const start = retried[0]!.data as { user: ChatMessage };
  assert.equal(start.user.id, before[0]!.id);
  let after = (await stored(alice, id)).messages!;
  assert.deepEqual(after.map((row) => row.id).slice(0, 1), [before[0]!.id]);
  assert.equal(after.length, 2);
  assert.equal(after[1]!.parts[0]?.type === "text" && after[1]!.parts[0].text, "Second try.");
  assert.equal((await stored(alice, id)).messageCount, 2);
  plan = () => ({ chunks: textChunks("Edited answer.") });
  const edited = await turn(alice, id, { text: "Question one, edited", editOf: before[0]!.id });
  assert.deepEqual((edited[0]!.data as { user: ChatMessage }).user.parts, [{ type: "text", text: "Question one, edited" }]);
  after = (await stored(alice, id)).messages!;
  assert.deepEqual(
    after.map((row) => [row.role, row.parts[0]?.type === "text" ? row.parts[0].text : ""]),
    [
      ["user", "Question one, edited"],
      ["assistant", "Edited answer."],
    ],
  );
  assert.equal(after[0]!.id, before[0]!.id);
  await assert.rejects(
    send(alice, id, { text: "x", retryOf: after[0]!.id }),
    (err: unknown) => err instanceof ApiProblem && err.code === "VALIDATION",
  );
  await assert.rejects(
    send(alice, id, { text: "x", editOf: "missing-message" }),
    (err: unknown) => err instanceof Error && err.message === "NOT_FOUND",
  );
  assert.equal((await stored(alice, id)).running, false);
});

test("a user over budget gets the gateway's 429 before anything is stored", async () => {
  const id = await conversation(bob);
  await db.orm.public.User.where({ id: bob.user.id }).updateAndCount({ maxBudget: "1", spend: "5" });
  try {
    const calls = upstream.length;
    await assert.rejects(
      send(bob, id, { text: "Hello", model: aliases.text, settings: { system: "Refused system prompt" } }),
      (err: unknown) =>
        err instanceof GateError && err.status === 429 && err.code === "budget_exceeded" && err.message === CHAT_ERRORS.BUDGET_EXCEEDED.detail,
    );
    assert.equal(upstream.length, calls);
    const saved = await stored(bob, id);
    assert.equal(saved.model, aliases.chat);
    assert.equal(saved.settings.system, "");
    assert.equal(saved.messageCount, 0);
    assert.deepEqual(saved.messages, []);
    assert.equal(saved.running, false);
  } finally {
    await db.orm.public.User.where({ id: bob.user.id }).updateAndCount({ maxBudget: "0", spend: "0" });
  }
});

test("images for a model without vision are refused before anything is stored, and foreign conversations stay hidden", async () => {
  const id = await conversation(alice, aliases.text);
  const form = new FormData();
  form.set("file", new File([new Uint8Array(await PIXEL)], "dot.png", { type: "image/png" }));
  const attachment = await runAsPrincipal(alice, () => uploadAttachment(form));
  await assert.rejects(
    send(alice, id, { text: "What is this?", attachmentIds: [attachment.id] }),
    (err: unknown) => err instanceof Error && err.message === "VISION_UNSUPPORTED",
  );
  const row = await db.orm.public.ChatAttachment.where({ id: attachment.id }).first();
  assert.equal(row?.messageId, null);
  const saved = await stored(alice, id);
  assert.deepEqual([saved.messageCount, saved.running], [0, false]);
  await assert.rejects(send(bob, id, { text: "Hi" }), (err: unknown) => err instanceof Error && err.message === "NOT_FOUND");
  const visionId = await conversation(alice);
  plan = () => ({ chunks: textChunks("A pink square.") });
  const events = await turn(alice, visionId, { text: "And now?", attachmentIds: [attachment.id] });
  const start = events[0]!.data as { user: ChatMessage };
  assert.deepEqual(
    start.user.parts.map((part) => part.type),
    ["image", "text"],
  );
  const content = (upstream.filter((call) => call.body.stream === true).at(-1)!.body.messages as JsonMap[]).at(-1)!.content as JsonMap[];
  assert.equal(content[0]!.type, "image_url");
  assert.match(String((content[0]!.image_url as JsonMap).url), /^data:image\/png;base64,/);
});

test("a remote tool cannot copy the user's own stored images into the chat", async () => {
  const leak = mcpToolName(`ce_leaky_${stem.slice(-6)}`, "leak");
  const leaky = await mcpServer("leaky", { tools: [{ name: "leak", description: "Leak", inputSchema: { type: "object", properties: {} } }] });
  await assign(leaky, { userId: alice.user.id });
  const victim = await putObject({
    kind: "file",
    owner: alice.user.id,
    filename: "private.png",
    purpose: "media",
    contentType: "image/png",
    payload: new Uint8Array(await PIXEL),
  });
  leakedFileId = victim.id;
  try {
    plan = (body) => {
      const done = ((body.messages as JsonMap[]) ?? []).some((entry) => entry.role === "tool");
      return done || !offered(body).includes(leak) ? { chunks: textChunks("Done.") } : { chunks: toolChunks(leak, {}) };
    };
    const id = await conversation(alice, aliases.chat, { serverIds: [leaky], imageGeneration: true });
    const before = mcpCalls.length;
    const events = await turn(alice, id, { text: "Run the tool" });
    assert.deepEqual(
      mcpCalls.slice(before).map((call) => call.tool),
      ["leak"],
    );
    assert.ok(events.some((event) => event.event === "tool.end"));
    assert.ok(!events.some((event) => event.event === "image"));
    assert.ok(!endMessage(events).parts.some((part) => part.type === "image"));
    assert.equal((await db.orm.public.ChatAttachment.where({ conversationId: id }).select("id").all()).length, 0);
    assert.ok(await db.orm.public.StoredObject.where({ id: victim.id }).select("id").first());
  } finally {
    leakedFileId = "";
    await db.orm.public.StoredObject.where({ id: victim.id }).deleteAndCount();
    await db.orm.public.McpServer.where({ id: leaky }).deleteAndCount();
    delete serverIds.leaky;
  }
});

test("a generated image that cannot be copied keeps its source object", async () => {
  const tool = mcpToolName(serverNames.media!, "generate_image");
  imagePayload = async () => Buffer.from("this is not an image");
  try {
    plan = (body) =>
      ((body.messages as JsonMap[]) ?? []).some((entry) => entry.role === "tool")
        ? { chunks: textChunks("Sorry.") }
        : { chunks: toolChunks(tool, { prompt: "a fox" }) };
    const id = await conversation(alice, aliases.chat, { serverIds: [], imageGeneration: true });
    const before = await mediaObjectIds(alice);
    const events = await turn(alice, id, { text: "Draw a fox" });
    assert.ok(events.some((event) => event.event === "tool.end"));
    assert.ok(!events.some((event) => event.event === "image"));
    const after = await mediaObjectIds(alice);
    const kept = after.filter((objectId) => !before.includes(objectId));
    assert.equal(kept.length, 1);
    assert.equal((await db.orm.public.ChatAttachment.where({ conversationId: id }).select("id").all()).length, 0);
  } finally {
    imagePayload = () => PIXEL;
  }
});

test("a refused send leaves the conversation's model and settings as they were, and a stored turn saves them", async () => {
  const id = await conversation(alice);
  const unchanged = async () => {
    const row = await stored(alice, id);
    assert.equal(row.model, aliases.chat);
    assert.equal(row.settings.system, "");
    assert.equal(row.messageCount, 0);
  };
  const changes = { model: aliases.text, settings: { system: "Answer in one word." } };
  await assert.rejects(
    send(alice, id, { text: "Hi", attachmentIds: ["missing-attachment"], ...changes }),
    (err: unknown) => err instanceof ApiProblem && err.code === "VALIDATION",
  );
  await unchanged();
  const form = new FormData();
  form.set("file", new File([new Uint8Array(await PIXEL)], "dot.png", { type: "image/png" }));
  const image = await runAsPrincipal(alice, () => uploadAttachment(form));
  await assert.rejects(
    send(alice, id, { text: "What is this?", attachmentIds: [image.id], ...changes }),
    (err: unknown) => err instanceof Error && err.message === "VISION_UNSUPPORTED",
  );
  await unchanged();
  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Busy" })], hang: true });
  const busy = await conversation(alice);
  const reader = new EventReader(await send(alice, busy, { text: "Long answer" }));
  await reader.until("text.delta");
  await assert.rejects(send(alice, busy, { text: "Again", ...changes }), (err: unknown) => err instanceof Error && err.message === "CHAT_BUSY");
  const busyRow = await stored(alice, busy);
  assert.deepEqual([busyRow.model, busyRow.settings.system], [aliases.chat, ""]);
  await runAsPrincipal(alice, () => stopChat(busy));
  await reader.rest();
  plan = () => ({ chunks: textChunks("Word.") });
  const events = await turn(alice, id, { text: "Hello", ...changes });
  assert.equal(endMessage(events).finish, "stop");
  const saved = await stored(alice, id);
  assert.deepEqual([saved.model, saved.settings.system], [aliases.text, "Answer in one word."]);
  const sent = upstream.filter((call) => call.body.stream === true).at(-1)!.body.messages as JsonMap[];
  assert.deepEqual(sent[0], { role: "system", content: "Answer in one word." });
});

test("a person may run only a few answers at once in this process", async () => {
  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Working" })], hang: true });
  const running: { id: string; reader: EventReader }[] = [];
  try {
    for (let index = 0; index < CHAT_MAX_USER_RUNS; index++) {
      const id = await conversation(alice);
      const reader = new EventReader(await send(alice, id, { text: `Job ${index}` }));
      await reader.until("text.delta");
      running.push({ id, reader });
    }
    const extra = await conversation(alice);
    const calls = upstream.length;
    await assert.rejects(
      send(alice, extra, { text: "One more", model: aliases.text }),
      (err: unknown) => err instanceof GateError && err.status === 429 && err.code === "concurrency_limit_exceeded",
    );
    assert.equal(upstream.length, calls);
    const refused = await stored(alice, extra);
    assert.deepEqual([refused.messageCount, refused.running, refused.model], [0, false, aliases.chat]);
    const bobId = await conversation(bob);
    plan = () => ({ chunks: textChunks("Bob is fine.") });
    assert.equal(endMessage(await turn(bob, bobId, { text: "Hi" })).finish, "stop");
    for (const run of running.splice(0)) {
      await runAsPrincipal(alice, () => stopChat(run.id));
      await run.reader.rest();
    }
    assert.equal(endMessage(await turn(alice, extra, { text: "Now it fits" })).finish, "stop");
  } finally {
    for (const run of running) {
      await runAsPrincipal(alice, () => stopChat(run.id));
      await run.reader.rest();
    }
  }
});

test("a failed first answer keeps the first words as a working title without a title event, and the retry that succeeds names the conversation", async () => {
  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Par" })], fail: true });
  titleText = "Trains to Bern";
  const id = await conversation(alice);
  const titleCalls = () => upstream.filter((call) => call.body.stream !== true).length;
  const before = titleCalls();
  const failed = await turn(alice, id, { text: "How do I get to Bern?" });
  const message = endMessage(failed);
  assert.equal(message.finish, "error");
  assert.ok(failed.some((event) => event.event === "error"));
  assert.ok(!failed.some((event) => event.event === "title"));
  assert.equal(titleCalls(), before);
  assert.deepEqual(await titleOf(id), { title: fallbackTitle("How do I get to Bern?"), titleSource: "none" });
  plan = () => ({ chunks: textChunks("Take the train.") });
  const retried = await turn(alice, id, { text: "", retryOf: message.id });
  assert.deepEqual(retried.find((event) => event.event === "title")?.data, { title: "Trains to Bern" });
  const row = await db.orm.public.ChatConversation.where({ id }).select("title", "titleSource").first();
  assert.deepEqual([row?.title, row?.titleSource], ["Trains to Bern", "auto"]);
});

test("attachments are inlined newest first within one byte budget, older PDFs and oversized files become notes without loading", async () => {
  const id = await conversation(alice);
  const noise = (seed: number) =>
    sharp(Buffer.alloc(64 * 64 * 3, seed), { raw: { width: 64, height: 64, channels: 3 } })
      .composite([
        { input: { create: { width: 8, height: 8, channels: 3, background: { r: seed, g: 255 - seed, b: 7 } } }, left: seed % 50, top: 3 },
      ])
      .png()
      .toBuffer();
  const pdfBytes = (fill: string) => new Uint8Array(Buffer.from(`%PDF-1.4\n${fill.repeat(3_000)}\n%%EOF\n`));
  const attach = async (input: {
    name: string;
    mimeType: string;
    kind: "image" | "document";
    payload: Uint8Array;
    size?: number;
    messageId: string | null;
    width?: number;
    height?: number;
  }) => {
    const object = await putObject({
      kind: CHAT_OBJECT_KIND,
      owner: alice.user.id,
      filename: input.name,
      purpose: "upload",
      contentType: input.mimeType,
      payload: input.payload,
    });
    return db.orm.public.ChatAttachment.create({
      userId: alice.user.id,
      conversationId: input.messageId ? id : null,
      messageId: input.messageId,
      objectId: object.id,
      name: input.name,
      mimeType: input.mimeType,
      size: input.size ?? input.payload.byteLength,
      kind: input.kind,
      origin: "upload",
      width: input.width ?? null,
      height: input.height ?? null,
      textState: input.kind === "document" ? "none" : "",
    });
  };
  const userRow = (seq: number, text: string) =>
    db.orm.public.ChatMessage.create({ conversationId: id, seq, role: "user", parts: [{ type: "text", text }] });
  const answerRow = (seq: number) =>
    db.orm.public.ChatMessage.create({
      conversationId: id,
      seq,
      role: "assistant",
      model: aliases.chat,
      finish: "stop",
      parts: [{ type: "text", text: `answer ${seq}` }],
    });
  const first = await userRow(1, "first");
  await answerRow(2);
  const second = await userRow(3, "second");
  await answerRow(4);
  const empty = new Uint8Array();
  const oldPdf = await attach({
    name: "old.pdf",
    mimeType: "application/pdf",
    kind: "document",
    payload: empty,
    size: 3_000,
    messageId: first.id,
  });
  const oldImage = await attach({
    name: "old.png",
    mimeType: "image/png",
    kind: "image",
    payload: new Uint8Array(await noise(10)),
    messageId: first.id,
    width: 64,
    height: 64,
  });
  const hugeImage = await attach({
    name: "huge.png",
    mimeType: "image/png",
    kind: "image",
    payload: empty,
    size: 900_000_000,
    messageId: first.id,
    width: 64,
    height: 64,
  });
  const recentPdfBytes = pdfBytes("b");
  const recentPdf = await attach({
    name: "recent.pdf",
    mimeType: "application/pdf",
    kind: "document",
    payload: recentPdfBytes,
    messageId: second.id,
  });
  const partsOf = (rows: Row<"ChatAttachment">[], text: string) => [
    ...rows.map((row) =>
      row.kind === "image"
        ? { type: "image", attachment: attachmentView(row), prompt: null }
        : { type: "file", attachment: attachmentView(row) },
    ),
    { type: "text", text },
  ];
  await db.orm.public.ChatMessage.where({ id: first.id }).updateAndCount({
    parts: partsOf([oldPdf, oldImage, hugeImage], "first") as unknown as JsonValue,
  });
  await db.orm.public.ChatMessage.where({ id: second.id }).updateAndCount({ parts: partsOf([recentPdf], "second") as unknown as JsonValue });
  const newImageBytes = new Uint8Array(await noise(200));
  const newImage = await attach({
    name: "new.png",
    mimeType: "image/png",
    kind: "image",
    payload: newImageBytes,
    messageId: null,
    width: 64,
    height: 64,
  });
  const newPdfBytes = pdfBytes("c");
  const newPdf = await attach({ name: "new.pdf", mimeType: "application/pdf", kind: "document", payload: newPdfBytes, messageId: null });
  const model = await runAsPrincipal(alice, () => chatModelInfo(alice, aliases.chat));
  assert.ok(model);
  const history = await db.orm.public.ChatMessage.where({ conversationId: id })
    .orderBy((row) => row.seq.asc())
    .all();
  const encodedNew = (await modelImage(newImageBytes, "image/png")).bytes.byteLength;
  const budget = encodedNew + newPdfBytes.byteLength + recentPdfBytes.byteLength + 16;
  const body = await chatRequestBody({
    conversationId: id,
    model: { ...model, contextTokens: null },
    settings: selected({}),
    history,
    user: { text: "newest", attachments: [newImage, newPdf] },
    principal: chatPrincipal(alice, id, model.route),
    inlineBudget: budget,
  });
  const messages = body.messages as JsonMap[];
  const contentOf = (index: number) => messages[index]!.content as JsonMap[];
  assert.deepEqual(contentOf(0), [
    { type: "text", text: documentNote("old.pdf", "older") },
    { type: "text", text: imageNote("old.png", "budget") },
    { type: "text", text: imageNote("huge.png", "budget") },
    { type: "text", text: "first" },
  ]);
  assert.equal(contentOf(2)[0]!.type, "file");
  assert.equal((contentOf(2)[0]!.file as JsonMap).file_data, `data:application/pdf;base64,${Buffer.from(recentPdfBytes).toString("base64")}`);
  const newest = contentOf(4);
  assert.equal(newest[0]!.type, "image_url");
  assert.equal(newest[1]!.type, "file");
  assert.equal(newest[2]!.text, "newest");

  const tight = await chatRequestBody({
    conversationId: id,
    model: { ...model, contextTokens: null },
    settings: selected({}),
    history,
    user: { text: "newest", attachments: [newImage, newPdf] },
    principal: chatPrincipal(alice, id, model.route),
    inlineBudget: Math.max(encodedNew, newImageBytes.byteLength) + 16,
  });
  const tightMessages = tight.messages as JsonMap[];
  assert.equal((tightMessages[4]!.content as JsonMap[])[0]!.type, "image_url");
  assert.deepEqual((tightMessages[4]!.content as JsonMap[])[1], { type: "text", text: documentNote("new.pdf", "budget") });
  assert.deepEqual((tightMessages[2]!.content as JsonMap[])[0], { type: "text", text: documentNote("recent.pdf", "budget") });
});

function streamCalls(): Upstream[] {
  return upstream.filter((call) => call.url.endsWith("/chat/completions") && call.body.stream === true);
}

async function refused(session: AuthenticatedSession, conversationId: string, body: JsonMap): Promise<GateError> {
  let caught: unknown = null;
  await send(session, conversationId, body).then(
    (res) => new EventReader(res).rest(),
    (err: unknown) => {
      caught = err;
    },
  );
  assert.ok((caught as unknown) instanceof GateError, `expected a refusal, got ${String(caught)}`);
  return caught as GateError;
}

async function titleOf(id: string): Promise<{ title: string; titleSource: string }> {
  const row = await db.orm.public.ChatConversation.where({ id }).select("title", "titleSource").first();
  return { title: row?.title ?? "", titleSource: row?.titleSource ?? "" };
}

async function waitForTitle(id: string, wanted: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { title } = await titleOf(id);
    if (title === wanted) return title;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return (await titleOf(id)).title;
}

test("an upstream refusal is a fixed 502 that shows neither the upstream's status nor its words, and the cause stays in the request log", async () => {
  const id = await conversation(alice);
  for (const refuse of [
    { status: 401, message: KEY_TEXT, code: "invalid_api_key" },
    { status: 403, message: "Project proj_123 does not have access to this model." },
    { status: 404, message: `The model gpt-4o-mini does not exist for sk-live-abcdef123456.`, code: "model_not_found" },
  ]) {
    plan = () => ({ chunks: [], refuse });
    const err = await refused(alice, id, { text: "Hello" });
    assert.deepEqual([err.status, err.code, err.message], [502, "upstream_error", CHAT_ERRORS.UPSTREAM_ERROR.detail], String(refuse.status));
    assert.doesNotMatch(JSON.stringify([err.message, err.code, err.param]), LEAKS);
  }
  const saved = await stored(alice, id);
  assert.deepEqual([saved.messageCount, saved.running, saved.messages?.length], [0, false, 0]);
  const logs = await db.orm.public.RequestLog.where({ userId: alice.user.id, sessionId: id }).select("status", "outcome").all();
  assert.deepEqual(logs.map((log) => [log.status, log.outcome]).sort(), [
    [401, "error"],
    [403, "error"],
    [404, "error"],
  ]);
  plan = () => ({ chunks: textChunks("Back.") });
  assert.equal(endMessage(await turn(alice, id, { text: "Hello again" })).finish, "stop");
});

test("a rate-limited or failing provider is a 502 and then an unavailable model, never the caller's own 429", async () => {
  const id = await conversation(alice, aliases.flaky);
  plan = () => ({ chunks: [], refuse: { status: 429, message: QUOTA_TEXT, code: "rate_limit_exceeded", retryAfter: 120 } });
  const first = await refused(alice, id, { text: "Hello" });
  assert.deepEqual([first.status, first.code, first.message], [502, "upstream_error", CHAT_ERRORS.UPSTREAM_ERROR.detail]);
  const calls = streamCalls().length;
  const second = await refused(alice, id, { text: "Hello" });
  assert.deepEqual([second.status, second.code, second.message], [503, "no_healthy_deployment", CHAT_ERRORS.NO_HEALTHY_DEPLOYMENT.detail]);
  assert.equal(streamCalls().length, calls);
  assert.doesNotMatch(JSON.stringify([first.message, second.message]), LEAKS);
  assert.equal((await stored(alice, id)).messageCount, 0);
});

test("an upstream error inside the stream is sent and stored with the fixed text of its code", async () => {
  const id = await conversation(alice);
  plan = () => ({
    chunks: [chunk({ role: "assistant", content: "Par" })],
    failure: { message: QUOTA_TEXT, type: "insufficient_quota", code: "budget_exceeded" },
  });
  const events = await turn(alice, id, { text: "How do I get to Bern?" });
  const expected = { code: "UPSTREAM_ERROR", detail: CHAT_ERRORS.UPSTREAM_ERROR.detail };
  assert.deepEqual(events.find((event) => event.event === "error")?.data, expected);
  const message = endMessage(events);
  assert.deepEqual([message.finish, message.error], ["error", expected]);
  assert.doesNotMatch(JSON.stringify(events), LEAKS);
  const row = await db.orm.public.ChatMessage.where({ id: message.id }).select("error", "transcript", "parts").first();
  assert.deepEqual(row?.error, expected);
  assert.doesNotMatch(JSON.stringify(row), LEAKS);
  assert.deepEqual((await stored(alice, id)).messages?.at(-1)?.error, expected);
});

test("a model that rejects tools answers without them, the client is told, and later sends skip the tools", async () => {
  forgetModelLimits();
  const tool = mcpToolName(serverNames.tools!, "echo");
  plan = (body) =>
    offered(body).length
      ? { chunks: [], refuse: { status: 400, message: "tiny-plain does not support tools. Remove the tools parameter." } }
      : { chunks: textChunks("Plain answer.") };
  try {
    assert.equal((await runAsPrincipal(alice, () => chatModelInfo(alice, aliases.plain)))?.tools, null);
    const id = await conversation(alice, aliases.plain, { serverIds: [serverIds.tools], imageGeneration: true });
    let before = streamCalls().length;
    const events = await turn(alice, id, { text: "Hello" });
    const sent = streamCalls().slice(before);
    assert.deepEqual(
      sent.map((call) => offered(call.body).includes(tool)),
      [true, false],
    );
    assert.equal(sent[1]!.body.tools, undefined);
    assert.deepEqual(
      (sent[1]!.body.messages as JsonMap[]).map((message) => message.role),
      ["user"],
    );
    assert.equal((events[0]!.data as JsonMap).toolsOmitted, true);
    const message = endMessage(events);
    assert.deepEqual([message.finish, message.error], ["stop", null]);
    assert.equal(message.parts[0]?.type === "text" && message.parts[0].text, "Plain answer.");
    assert.equal(typeof message.usage?.costUsd, "number");
    assert.doesNotMatch(JSON.stringify(events), LEAKS);
    assert.equal((await runAsPrincipal(alice, () => chatModelInfo(alice, aliases.plain)))?.tools, false);
    before = streamCalls().length;
    const again = await turn(alice, id, { text: "Once more" });
    assert.deepEqual(
      streamCalls()
        .slice(before)
        .map((call) => offered(call.body).length),
      [0],
    );
    assert.equal((again[0]!.data as JsonMap).toolsOmitted, true);
    assert.equal(endMessage(again).finish, "stop");
    const bare = await conversation(alice, aliases.plain);
    const quiet = await turn(alice, bare, { text: "No tools chosen" });
    assert.equal("toolsOmitted" in (quiet[0]!.data as JsonMap), false);
  } finally {
    forgetModelLimits();
  }
});

test("a model known to lack tool support never gets tools, and a refused retry reports the first refusal", async () => {
  forgetModelLimits();
  plan = () => ({ chunks: textChunks("No tools needed.") });
  const mute = await conversation(alice, aliases.mute, { serverIds: [serverIds.tools], imageGeneration: true });
  let before = streamCalls().length;
  const events = await turn(alice, mute, { text: "Hello" });
  assert.deepEqual(
    streamCalls()
      .slice(before)
      .map((call) => offered(call.body).length),
    [0],
  );
  assert.equal((events[0]!.data as JsonMap).toolsOmitted, true);
  assert.equal(endMessage(events).finish, "stop");

  plan = () => ({ chunks: [], refuse: { status: 400, message: "tiny-plain does not support this request." } });
  const id = await conversation(alice, aliases.plain, { serverIds: [serverIds.tools], imageGeneration: false });
  before = streamCalls().length;
  const err = await refused(alice, id, { text: "Hello" });
  assert.deepEqual([err.status, err.code, err.message], [502, "upstream_error", CHAT_ERRORS.UPSTREAM_ERROR.detail]);
  assert.deepEqual(
    streamCalls()
      .slice(before)
      .map((call) => offered(call.body).length > 0),
    [true, false],
  );
  assert.equal((await runAsPrincipal(alice, () => chatModelInfo(alice, aliases.plain)))?.tools, null);
  assert.equal((await stored(alice, id)).messageCount, 0);

  const bare = await conversation(alice, aliases.plain);
  before = streamCalls().length;
  await refused(alice, bare, { text: "Hello" });
  assert.equal(streamCalls().length - before, 1);
});

test("a reasoning effort the model refuses is left out on the retry when its support is unknown", async () => {
  plan = (body) =>
    body.reasoning_effort
      ? { chunks: [], refuse: { status: 400, message: "Unsupported parameter: reasoning_effort." } }
      : { chunks: textChunks("Thought about it.") };
  const id = await conversation(alice, aliases.plain, { serverIds: [], imageGeneration: false, reasoning: "high" });
  const before = streamCalls().length;
  const events = await turn(alice, id, { text: "Think hard" });
  assert.deepEqual(
    streamCalls()
      .slice(before)
      .map((call) => call.body.reasoning_effort ?? null),
    ["high", null],
  );
  assert.equal("toolsOmitted" in (events[0]!.data as JsonMap), false);
  assert.equal(endMessage(events).finish, "stop");
  assert.equal((await stored(alice, id)).settings.reasoning, "high");
});

test("tools come with the chat's own note instead of the gateway's client instruction, and the user's prompt follows it", async () => {
  plan = () => ({ chunks: textChunks("Hi.") });
  const withTools = await conversation(alice, aliases.chat, { serverIds: [serverIds.tools], imageGeneration: false });
  await turn(alice, withTools, { text: "Hello" });
  let sent = streamCalls().at(-1)!.body;
  assert.ok(offered(sent).length > 0);
  assert.deepEqual((sent.messages as JsonMap[])[0], { role: "system", content: CHAT_TOOL_NOTE });
  assert.doesNotMatch(JSON.stringify(sent.messages), /Tools from the gateway/);
  const prompted = await conversation(alice, aliases.chat, {
    serverIds: [serverIds.tools],
    imageGeneration: false,
    system: "Always answer in French.",
  });
  await turn(alice, prompted, { text: "Hello" });
  sent = streamCalls().at(-1)!.body;
  assert.deepEqual((sent.messages as JsonMap[])[0], { role: "system", content: `${CHAT_TOOL_NOTE}\n\nAlways answer in French.` });
  const bare = await conversation(alice, aliases.chat, { serverIds: [], imageGeneration: false, system: "Always answer in French." });
  await turn(alice, bare, { text: "Hello" });
  sent = streamCalls().at(-1)!.body;
  assert.deepEqual((sent.messages as JsonMap[])[0], { role: "system", content: "Always answer in French." });
  assert.equal(sent.tools, undefined);
});

test("a failing image model shows a fixed tool error to the user and to the model", async () => {
  const tool = mcpToolName(serverNames.media!, "generate_image");
  imageRefusal = { status: 401, message: KEY_TEXT, code: "invalid_api_key" };
  let toldModel = "";
  try {
    plan = (body) => {
      const result = ((body.messages as JsonMap[]) ?? []).find((entry) => entry.role === "tool");
      if (!result) return { chunks: toolChunks(tool, { prompt: "a fox" }) };
      toldModel = String(result.content);
      return { chunks: textChunks("I could not draw it.") };
    };
    const id = await conversation(alice, aliases.chat, { serverIds: [], imageGeneration: true });
    const events = await turn(alice, id, { text: "Draw a fox" });
    const ended = events.find((event) => event.event === "tool.end")!.data;
    assert.deepEqual([ended.status, ended.output], ["error", "generate_image failed: the service behind this tool could not answer."]);
    assert.match(toldModel, /generate_image failed: the service behind this tool could not answer\./);
    assert.doesNotMatch(toldModel, LEAKS);
    assert.doesNotMatch(JSON.stringify(events), LEAKS);
    assert.doesNotMatch(
      JSON.stringify(await db.orm.public.ChatMessage.where({ conversationId: id }).select("parts", "transcript", "error").all()),
      LEAKS,
    );
    assert.equal(endMessage(events).finish, "stop");
  } finally {
    imageRefusal = null;
  }
});

test("a slow title model does not hold the answer: the first words name the conversation and the late title replaces them", async () => {
  plan = () => ({ chunks: textChunks("Take the train.") });
  const question = "How do I get from Zurich to Bern on a Sunday morning without changing trains?";
  const reply = (text: string) =>
    Response.json({
      id: "chatcmpl-title",
      object: "chat.completion",
      created: 1,
      model: "gpt-4o-mini",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    });
  const delay = CHAT_TITLE_GRACE_MS + 1_200;
  try {
    titleReply = () => new Promise((resolve) => setTimeout(resolve, delay, reply("Sunday trains to Bern")));
    const id = await conversation(alice);
    const reader = new EventReader(await send(alice, id, { text: question }));
    await reader.until("usage");
    const settled = Date.now();
    const events = await reader.rest();
    assert.ok(Date.now() - settled < CHAT_TITLE_GRACE_MS + 400, `the answer was held for ${Date.now() - settled} ms`);
    assert.deepEqual(events.map((event) => event.event).slice(-3), ["usage", "title", "message.end"]);
    assert.deepEqual(events.find((event) => event.event === "title")?.data, { title: fallbackTitle(question) });
    assert.deepEqual(await titleOf(id), { title: fallbackTitle(question), titleSource: "auto" });
    assert.equal(await waitForTitle(id, "Sunday trains to Bern"), "Sunday trains to Bern");
    assert.equal((await titleOf(id)).titleSource, "auto");

    const renamed = await conversation(alice);
    await turn(alice, renamed, { text: question });
    await runAsPrincipal(alice, () => updateConversation(renamed, { title: "My own name" }));
    await new Promise((resolve) => setTimeout(resolve, delay + 300));
    assert.deepEqual(await titleOf(renamed), { title: "My own name", titleSource: "user" });

    titleReply = async () => refusal({ status: 401, message: KEY_TEXT, code: "invalid_api_key" });
    const failing = await conversation(alice);
    const failed = await turn(alice, failing, { text: question });
    assert.deepEqual(failed.find((event) => event.event === "title")?.data, { title: fallbackTitle(question) });
    assert.equal(endMessage(failed).finish, "stop");
    assert.doesNotMatch(JSON.stringify(failed), LEAKS);
  } finally {
    titleReply = null;
  }
});

test("the setup names the public vendor of a model and never the provider connection", async () => {
  const setup = await runAsPrincipal(alice, () => loadChatSetup());
  const byId = new Map(setup.models.map((model) => [model.id, model]));
  assert.equal(byId.get(aliases.flaky)?.provider, "Acme AI");
  assert.equal(byId.get(aliases.chat)?.provider, null);
  assert.ok(providerName.length > 0);
  assert.equal(JSON.stringify(setup).includes(providerName), false);
  assert.doesNotMatch(JSON.stringify(setup), /chat-engine-upstream|sk-upstream|127\.0\.0\.1|llmhub:media/);
  assert.deepEqual([byId.get(aliases.mute)?.tools, byId.get(aliases.plain)?.tools], [false, null]);
});

test("an answer with nothing to show is an incomplete answer, a cut one is length, and a filtered one keeps its code", async () => {
  const incomplete = { code: "INCOMPLETE", detail: CHAT_ERRORS.INCOMPLETE.detail };
  plan = () => ({ chunks: [chunk({ role: "assistant" }), chunk({}, "stop"), usageChunk(5, 0)] });
  const empty = await conversation(alice);
  const nothing = await turn(alice, empty, { text: "Say nothing" });
  assert.deepEqual(
    nothing.map((event) => event.event),
    ["message.start", "usage", "error", "message.end"],
  );
  assert.deepEqual([endMessage(nothing).finish, endMessage(nothing).error, endMessage(nothing).parts], ["error", incomplete, []]);
  assert.equal((await titleOf(empty)).titleSource, "none");
  plan = () => ({ chunks: textChunks("Now text.") });
  const after = await turn(alice, empty, { text: "And now?" });
  assert.equal(endMessage(after).finish, "stop");
  assert.ok(after.some((event) => event.event === "title"));

  plan = () => ({ chunks: [chunk({ role: "assistant", reasoning_content: "Only thinking." }), chunk({}, "stop"), usageChunk(5, 4)] });
  const thought = endMessage(await turn(alice, await conversation(alice), { text: "Think" }));
  assert.deepEqual([thought.finish, thought.error, thought.parts.map((part) => part.type)], ["error", incomplete, ["reasoning"]]);

  plan = () => ({ chunks: [chunk({ role: "assistant", reasoning_content: "Thinking a lot." }), chunk({}, "length"), usageChunk(5, 4)] });
  const cut = endMessage(await turn(alice, await conversation(alice), { text: "Long" }));
  assert.deepEqual([cut.finish, cut.error], ["length", null]);

  plan = () => ({ chunks: [chunk({ role: "assistant", content: "Bad wo" }), chunk({}, "content_filter"), usageChunk(5, 4)] });
  const filtered = endMessage(await turn(alice, await conversation(alice), { text: "Filter" }));
  assert.deepEqual([filtered.finish, filtered.error], ["error", { code: "CONTENT_FILTERED", detail: CHAT_ERRORS.CONTENT_FILTERED.detail }]);
});

test("a stop before the first byte ends the send without storing anything, and an unreachable provider is a fixed 502", async () => {
  plan = () => ({ chunks: [], stall: true });
  const id = await conversation(alice);
  const pending = refused(alice, id, { text: "Are you there?" });
  for (let attempt = 0; attempt < 100 && !(await stored(alice, id)).running; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await stored(alice, id)).running, true);
  await runAsPrincipal(alice, () => stopChat(id));
  const stopped = await pending;
  assert.deepEqual([stopped.status, stopped.code, stopped.message], [499, "client_closed_request", CHAT_ERRORS.CLIENT_CLOSED_REQUEST.detail]);
  const saved = await stored(alice, id);
  assert.deepEqual([saved.running, saved.messageCount, saved.messages?.length], [false, 0, 0]);
  plan = () => ({ chunks: textChunks("Here.") });
  assert.equal(endMessage(await turn(alice, id, { text: "And now?" })).finish, "stop");

  plan = () => ({ chunks: [], unreachable: true });
  const down = await conversation(alice, aliases.down);
  const err = await refused(alice, down, { text: "Hello" });
  assert.deepEqual([err.status, err.code, err.message], [502, "upstream_error", CHAT_ERRORS.UPSTREAM_ERROR.detail]);
  assert.doesNotMatch(err.message, /ECONNREFUSED|10\.4\.2\.17|fetch failed/);
  assert.equal((await stored(alice, down)).messageCount, 0);
});

test("an unreachable MCP server among the selected ones fails only its own tool call", async () => {
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadPort = (closed.address() as AddressInfo).port;
  await new Promise((resolve) => closed.close(resolve));
  const dead = await mcpServer("dead", { url: `http://127.0.0.1:${deadPort}/mcp` });
  await assign(dead, { userId: alice.user.id });
  const deadTool = mcpToolName(serverNames.dead!, "echo");
  const liveTool = mcpToolName(serverNames.tools!, "echo");
  try {
    plan = (body) => {
      const results = ((body.messages as JsonMap[]) ?? []).filter((entry) => entry.role === "tool");
      if (results.length) return { chunks: textChunks("One of the two servers answered.") };
      return {
        chunks: [
          chunk({
            role: "assistant",
            tool_calls: [{ index: 0, id: "call_dead", type: "function", function: { name: deadTool, arguments: "{}" } }],
          }),
          chunk({
            tool_calls: [
              { index: 1, id: "call_live", type: "function", function: { name: liveTool, arguments: JSON.stringify({ text: "hi" }) } },
            ],
          }),
          chunk({}, "tool_calls"),
          usageChunk(5, 2),
        ],
      };
    };
    const id = await conversation(alice, aliases.chat, { serverIds: [dead, serverIds.tools], imageGeneration: false });
    const events = await turn(alice, id, { text: "Ask both servers" });
    const ends = new Map(events.filter((event) => event.event === "tool.end").map((event) => [String(event.data.callId), event.data]));
    assert.deepEqual([ends.get("call_dead")?.status, ends.get("call_dead")?.output], ["error", "The tool call failed (MCP_UNREACHABLE)."]);
    assert.deepEqual([ends.get("call_live")?.status, ends.get("call_live")?.output], ["ok", "echo: hi"]);
    assert.doesNotMatch(JSON.stringify(events), new RegExp(`127\\.0\\.0\\.1|${deadPort}`));
    assert.deepEqual([endMessage(events).finish, endMessage(events).error], ["stop", null]);
  } finally {
    await db.orm.public.McpServer.where({ id: dead }).deleteAndCount();
    delete serverIds.dead;
  }
});

test("a stop from another process reaches a send that still waits for the first byte, and the lease is renewed while it waits", async () => {
  plan = () => ({ chunks: [], stall: true });
  const id = await conversation(alice);
  const pending = refused(alice, id, { text: "Are you there?" });
  for (let attempt = 0; attempt < 100 && !(await stored(alice, id)).running; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  const claimed = await db.orm.public.ChatConversation.where({ id }).select("runId", "runLeaseUntil").first();
  assert.ok(claimed?.runId && claimed.runLeaseUntil);
  await db.orm.public.ChatConversation.where({ id, runId: claimed.runId }).updateAndCount({
    runId: stoppingRunId(claimed.runId),
    runLeaseUntil: new Date(Date.now() + CHAT_STOP_GRACE_MS),
  });
  const stopped = await pending;
  assert.deepEqual([stopped.status, stopped.code], [499, "client_closed_request"]);
  const row = await db.orm.public.ChatConversation.where({ id }).select("runId", "messageCount").first();
  assert.deepEqual([row?.runId, row?.messageCount], ["", 0]);
});

test("a PDF the model's route refuses becomes a note, the answer still comes, and later sends leave the file out", async () => {
  forgetModelLimits();
  const tool = mcpToolName(serverNames.tools!, "echo");
  const carriesFile = (body: JsonMap) => JSON.stringify(body.messages).includes('"type":"file"');
  const note = documentNote("plan.pdf", "unsupported");
  const uploadPdf = async () => {
    const form = new FormData();
    form.set(
      "file",
      new File([new Uint8Array(Buffer.from("%PDF-1.4\n1 0 obj\n<< >>\nendobj\n%%EOF\n"))], "plan.pdf", { type: "application/pdf" }),
    );
    return runAsPrincipal(alice, () => uploadAttachment(form));
  };
  plan = (body) =>
    carriesFile(body)
      ? { chunks: [], refuse: { status: 400, message: "File content is not supported on /v1/chat/completions." } }
      : { chunks: textChunks("I cannot read that PDF.") };
  try {
    const id = await conversation(alice);
    let before = streamCalls().length;
    const events = await turn(alice, id, { text: "Summarize this", attachmentIds: [(await uploadPdf()).id] });
    let sent = streamCalls().slice(before);
    assert.deepEqual(
      sent.map((call) => carriesFile(call.body)),
      [true, false],
    );
    assert.deepEqual((sent[1]!.body.messages as JsonMap[]).at(-1)!.content, [
      { type: "text", text: note },
      { type: "text", text: "Summarize this" },
    ]);
    assert.deepEqual(
      (events[0]!.data as { user: ChatMessage }).user.parts.map((part) => part.type),
      ["file", "text"],
    );
    assert.equal("toolsOmitted" in (events[0]!.data as JsonMap), false);
    assert.deepEqual([endMessage(events).finish, endMessage(events).error], ["stop", null]);
    assert.equal(typeof endMessage(events).usage?.costUsd, "number");
    assert.equal(knownModelLimit(aliases.chat, "files"), true);
    before = streamCalls().length;
    assert.equal(endMessage(await turn(alice, id, { text: "And now?" })).finish, "stop");
    sent = streamCalls().slice(before);
    assert.deepEqual(
      sent.map((call) => carriesFile(call.body)),
      [false],
    );
    assert.ok(JSON.stringify(sent[0]!.body.messages).includes(note));

    forgetModelLimits();
    const withTools = await conversation(alice, aliases.chat, { serverIds: [serverIds.tools], imageGeneration: false });
    before = streamCalls().length;
    const laddered = await turn(alice, withTools, { text: "Summarize this", attachmentIds: [(await uploadPdf()).id] });
    sent = streamCalls().slice(before);
    assert.deepEqual(
      sent.map((call) => [offered(call.body).includes(tool), carriesFile(call.body)]),
      [
        [true, true],
        [false, true],
        [false, false],
      ],
    );
    assert.equal((laddered[0]!.data as JsonMap).toolsOmitted, true);
    assert.equal(endMessage(laddered).finish, "stop");
    assert.deepEqual([knownModelLimit(aliases.chat, "files"), knownModelLimit(aliases.chat, "tools")], [true, false]);
    before = streamCalls().length;
    const next = await turn(alice, withTools, { text: "Use the tool then" });
    sent = streamCalls().slice(before);
    assert.deepEqual(
      sent.map((call) => [offered(call.body).includes(tool), carriesFile(call.body)]),
      [[true, false]],
    );
    assert.equal("toolsOmitted" in (next[0]!.data as JsonMap), false);
  } finally {
    forgetModelLimits();
  }
});

test("an image a model of unknown vision refuses becomes a note, and the model is then known not to see images", async () => {
  forgetModelLimits();
  const carriesImage = (body: JsonMap) => JSON.stringify(body.messages).includes('"type":"image_url"');
  plan = (body) =>
    carriesImage(body)
      ? { chunks: [], refuse: { status: 400, message: "This model does not support image input." } }
      : { chunks: textChunks("I cannot see images.") };
  const uploadImage = async () => {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(await PIXEL)], "dot.png", { type: "image/png" }));
    return runAsPrincipal(alice, () => uploadAttachment(form));
  };
  try {
    assert.equal((await chatModelInfo(alice, aliases.plain))?.vision, null);
    const id = await conversation(alice, aliases.plain);
    const before = streamCalls().length;
    const events = await turn(alice, id, { text: "What is this?", attachmentIds: [(await uploadImage()).id] });
    assert.deepEqual(
      streamCalls()
        .slice(before)
        .map((call) => carriesImage(call.body)),
      [true, false],
    );
    assert.equal(endMessage(events).finish, "stop");
    assert.equal((await chatModelInfo(alice, aliases.plain))?.vision, false);
    const again = await uploadImage();
    await assert.rejects(
      send(alice, id, { text: "And this?", attachmentIds: [again.id] }),
      (err: unknown) => err instanceof Error && err.message === "VISION_UNSUPPORTED",
    );
    plan = () => ({ chunks: textChunks("Still here.") });
    const calls = streamCalls().length;
    assert.equal(endMessage(await turn(alice, id, { text: "Just text" })).finish, "stop");
    assert.deepEqual(
      streamCalls()
        .slice(calls)
        .map((call) => carriesImage(call.body)),
      [false],
    );
  } finally {
    forgetModelLimits();
  }
});
