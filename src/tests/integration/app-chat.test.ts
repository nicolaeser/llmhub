import assert from "node:assert/strict";
import { test, afterAll, beforeAll } from "bun:test";
import { cookies } from "next/headers";
import sharp from "sharp";
import db from "@/lib/db/prisma";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { createSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { CHAT_AGENT, CHAT_OBJECT_KIND, CHAT_PAGE_SIZE, CHAT_TITLE_AGENT } from "@/lib/chat/constants";
import { CHAT_ERRORS } from "@/lib/chat/error-codes";
import { stopLocalCatalogTasks } from "@/lib/gateway/catalog/catalog-tasks";
import { readPin, runSession } from "@/lib/gateway/routing/account-affinity";
import { loginData } from "@/lib/gateway/upstreams/credentials";
import { kimiApiBase } from "@/lib/gateway/upstreams/kimi";
import { createProvider } from "@/lib/providers/connections";
import { GET as instanceRoute } from "@/app/api/app/v1/instance/route";
import { GET as setupRoute } from "@/app/api/app/v1/chat/setup/route";
import { GET as listRoute, POST as createRoute } from "@/app/api/app/v1/chat/conversations/route";
import { DELETE as deleteRoute, GET as getRoute, PATCH as patchRoute } from "@/app/api/app/v1/chat/conversations/[id]/route";
import { POST as sendRoute } from "@/app/api/app/v1/chat/conversations/[id]/messages/route";
import { POST as stopRoute } from "@/app/api/app/v1/chat/conversations/[id]/stop/route";
import { POST as uploadRoute } from "@/app/api/app/v1/chat/attachments/route";
import { GET as contentRoute } from "@/app/api/app/v1/chat/attachments/[id]/content/route";
import { POST as webSendRoute } from "@/app/internal-api/chat/conversations/[id]/messages/route";
import { signedInWithRole, type AppRoute } from "./support/app-api";
import { closeDatabase, ownerSession, uniqueName } from "./support/database";
import { TestData } from "./support/fixtures";
import { setRequestHeaders } from "./support/next-request.mjs";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { ChatAttachment, ChatConversation, ChatConversationPage, ChatMessage, ChatSetup } from "@/types/chat";
import type { JsonMap } from "@/types/gateway";

const UPSTREAM = "https://chat-upstream.test/v1";
const KIMI_MODEL = "kimi-for-coding";
const CODEX_MODEL = "gpt-5.1-codex";
const P = PERMISSIONS;
const data = new TestData();
const roleIds: string[] = [];
const userIds: string[] = [];
const stem = uniqueName("chat");
const alias = `${stem}-model`;
const ids = { provider: "" };
const STREAM_EVENTS = new Set([
  "message.start",
  "text.delta",
  "reasoning.delta",
  "tool.start",
  "tool.end",
  "image",
  "citation",
  "usage",
  "title",
  "message.end",
  "error",
]);
let owner: AuthenticatedSession;
let held: { release: () => void; promise: Promise<void> } | null = null;
let upstreamRefusal: { status: number; message: string } | null = null;

type Problem = { code?: string; status?: number; title?: string; detail?: string; errors?: { pointer?: string; parameter?: string }[] };
type CallInit = {
  method?: string;
  token?: string;
  json?: unknown;
  body?: BodyInit;
  params?: Record<string, string>;
  search?: string;
  signal?: AbortSignal;
};

function hold() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  held = { release, promise };
  return held;
}

function streamed(signal: AbortSignal | null | undefined, model: string): Response {
  function chunk(delta: JsonMap, finish: string | null = null, usage?: JsonMap): string {
    const choices = usage ? [] : [{ index: 0, delta, finish_reason: finish }];
    return `data: ${JSON.stringify({ id: "chatcmpl-chat", object: "chat.completion.chunk", created: 1, model, choices, ...(usage ? { usage } : {}) })}\n\n`;
  }

  const encoder = new TextEncoder();
  const gate = held;
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(chunk({ role: "assistant", content: "Hello " })));
        if (gate) {
          const aborted = new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          await Promise.race([gate.promise, aborted]);
          if (signal?.aborted) {
            controller.error(signal.reason ?? new Error("aborted"));
            return;
          }
        }
        controller.enqueue(encoder.encode(chunk({ content: model === KIMI_MODEL ? "from the subscription." : "from the stub." })));
        controller.enqueue(encoder.encode(chunk({}, "stop")));
        controller.enqueue(encoder.encode(chunk({}, null, { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 })));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as JsonMap) : null;
  if (url === "https://chatgpt.com/backend-api/codex/responses" && body?.model === CODEX_MODEL && body.stream === true) {
    const events = [
      { type: "response.created", response: { id: "resp_chat" } },
      { type: "response.output_text.delta", delta: "Hello from Codex." },
      { type: "response.completed", response: { status: "completed", usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 } } },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const subscription = url === `${kimiApiBase("kimi")}/chat/completions` && body?.model === KIMI_MODEL;
  if (url === `${UPSTREAM}/chat/completions` || subscription) {
    if (upstreamRefusal) {
      return Response.json(
        { error: { message: upstreamRefusal.message, type: "invalid_request_error", code: "invalid_api_key" } },
        { status: upstreamRefusal.status },
      );
    }
    const model = subscription ? KIMI_MODEL : "gpt-4o-mini";
    if (body?.stream === true) return streamed(init?.signal, model);
    return Response.json({
      id: "chatcmpl-title",
      object: "chat.completion",
      created: 1,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "Stub greeting" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  }
  return Response.json({ error: { message: "offline" } }, { status: 404 });
}) as typeof fetch;

function request(init: CallInit): Request {
  const headers: Record<string, string> = { "x-forwarded-for": "203.0.113.21" };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.json !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://hub.local/api/app/v1/chat${init.search ?? ""}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.body ? { body: init.body } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

async function raw(route: AppRoute, init: CallInit = {}): Promise<Response> {
  setRequestHeaders({ "x-forwarded-for": "203.0.113.21", "user-agent": "llmhub-app/1.0.0 (ios)" });
  const res = await route(request(init), { params: Promise.resolve(init.params ?? {}) });
  assert.equal(res.headers.get("set-cookie"), null);
  return res;
}

async function webSend(userId: string, id: string, body: { text: string; model?: string }) {
  const { cookie } = await createSession(userId, "TOTP", { ipAddress: null, userAgent: null });
  setRequestHeaders({});
  (await cookies()).set(SESSION_COOKIE, cookie);
  return webSendRoute(
    new Request(new URL(`/internal-api/chat/conversations/${id}/messages`, new URL(env.NEXT_PUBLIC_APP_URL).origin), {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

async function call<T = unknown>(route: AppRoute, init: CallInit = {}) {
  const res = await raw(route, init);
  if (res.status === 204) return { status: 204, data: null as T | null, problem: null as Problem | null, res };
  const json = (await res.json()) as { data?: T } & Problem;
  const problem = res.headers.get("content-type") === "application/problem+json" ? json : null;
  return { status: res.status, data: (json.data ?? null) as T | null, problem, res };
}

async function ok<T>(route: AppRoute, init: CallInit): Promise<T> {
  const answer = await call<T>(route, init);
  assert.equal(answer.status, 200, JSON.stringify(answer.problem));
  return answer.data as T;
}

async function refused(route: AppRoute, init: CallInit, status: number, code: string) {
  const answer = await call(route, init);
  assert.deepEqual([answer.status, answer.problem?.code], [status, code], `${init.method ?? "GET"} ${JSON.stringify(init.params ?? {})}`);
  assert.equal(answer.res.headers.get("cache-control"), "no-store");
  return answer.problem!;
}

type StreamEvent = { event: string; data: JsonMap };

function eventsOf(text: string): StreamEvent[] {
  return text
    .split("\n\n")
    .map((block) => block.split("\n").filter((line) => line && !line.startsWith(":")))
    .filter((lines) => lines.length > 0)
    .map((lines) => ({
      event: lines.find((line) => line.startsWith("event: "))?.slice(7) ?? "",
      data: JSON.parse(
        lines
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n"),
      ) as JsonMap,
    }));
}

async function within<T>(promise: Promise<T>, label: string, ms = 20_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function streamReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    async until(event: string): Promise<StreamEvent[]> {
      for (;;) {
        const seen = eventsOf(text);
        if (seen.some((entry) => entry.event === event) && text.endsWith("\n\n")) return seen;
        const next = await within(reader.read(), `waiting for ${event}`);
        if (next.done) return eventsOf(text);
        text += decoder.decode(next.value, { stream: true });
      }
    },
    async rest(): Promise<StreamEvent[]> {
      for (;;) {
        const next = await within(reader.read(), "reading the stream to its end");
        if (next.done) return eventsOf(text);
        text += decoder.decode(next.value, { stream: true });
      }
    },
    cancel: () => reader.cancel().catch(() => undefined),
  };
}

function textOf(message: ChatMessage): string {
  return message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

async function chatUser(permissions: readonly Permission[] = [P.CHAT_USE]) {
  const signed = await signedInWithRole(data, permissions, roleIds);
  userIds.push(signed.user.id);
  return signed;
}

async function png(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 90, b: 200 } } })
    .png()
    .toBuffer();
}

function upload(bytes: Buffer, name: string, type: string): FormData {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(bytes)], name, { type }));
  return form;
}

beforeAll(async () => {
  owner = await ownerSession();
  const created = await runAsPrincipal(owner, () =>
    createProvider({ name: uniqueName("upstream"), kind: "openai_compat", baseUrl: UPSTREAM, apiKey: "sk-upstream" }),
  );
  stopLocalCatalogTasks();
  ids.provider = created.provider.id;
  await db.orm.public.ModelGroup.create({
    alias,
    deployments: (relation) => relation.create([{ kind: "openai_compat", providerId: ids.provider, model: "gpt-4o-mini" }]),
  });
});

async function removeChatModel(model: string, providerId: string) {
  await db.orm.public.UsageDaily.where({ model }).deleteAndCount();
  await db.orm.public.RequestLog.where({ model }).deleteAndCount();
  await db.orm.public.SpendEvent.where({ model }).deleteAndCount();
  await db.orm.public.ModelGroup.where({ alias: model }).deleteAndCount();
  await db.orm.public.ProviderConnection.where({ id: providerId }).deleteAndCount();
}

afterAll(async () => {
  held?.release();
  stopLocalCatalogTasks();
  if (userIds.length) {
    await db.orm.public.ChatConversation.where((row) => row.userId.in(userIds)).deleteAndCount();
    await db.orm.public.StoredObject.where({ kind: CHAT_OBJECT_KIND })
      .where((row) => row.owner.in(userIds))
      .deleteAndCount();
  }
  await removeChatModel(alias, ids.provider);
  await data.cleanup();
  if (roleIds.length) await db.orm.public.Role.where((role) => role.id.in(roleIds)).deleteAndCount();
  await db.orm.public.GatewayAuditLog.where({ actor: owner.user.id }).deleteAndCount();
  await db.orm.public.User.where({ id: owner.user.id }).deleteAndCount();
  await closeDatabase();
});

test("the instance reports the chat capability from API revision 10 on", async () => {
  const described = await ok<{ api: { revision: number }; capabilities: Record<string, boolean> }>(instanceRoute as AppRoute, {});
  assert.ok(described.api.revision >= 10);
  assert.equal(described.capabilities.chat, true);
});

test("a role without chat:use is refused on every chat operation before anything runs", async () => {
  const { token } = await chatUser([P.KEYS_READ]);
  const id = { id: "c1" };
  const operations: [AppRoute, CallInit][] = [
    [setupRoute, {}],
    [listRoute, {}],
    [createRoute, { method: "POST", json: { model: alias } }],
    [getRoute, { params: id }],
    [patchRoute, { method: "PATCH", params: id, json: { pinned: true } }],
    [deleteRoute, { method: "DELETE", params: id }],
    [sendRoute, { method: "POST", params: id, json: { text: "Hello" } }],
    [stopRoute, { method: "POST", params: id }],
    [uploadRoute, { method: "POST", body: upload(await png(4, 4), "a.png", "image/png") }],
    [contentRoute, { params: id }],
  ];
  for (const [route, init] of operations) await refused(route, { ...init, token }, 403, "FORBIDDEN");
  assert.equal((await call(listRoute, {})).status, 401);
});

async function subscriptionProvider(kind: "kimi" | "codex") {
  const login = loginData({
    account: `${uniqueName("chat")}@example.test`,
    plan: "pro",
    tokens: { access: uniqueName("access"), refresh: uniqueName("refresh"), accountId: uniqueName("account"), residency: "" },
    expiresAt: Date.now() + 3_600_000,
  });
  return db.orm.public.ProviderConnection.create({
    name: uniqueName(kind),
    kind,
    discovered: [{ id: kind === "kimi" ? KIMI_MODEL : CODEX_MODEL, contextLength: 128_000 }],
    login: (relation) => relation.create(login),
  });
}

test("app chat requires providers:read to offer and stream a subscription-only model", async () => {
  const { token } = await chatUser([P.CHAT_USE, P.PROVIDERS_READ]);
  const chatOnly = await chatUser();
  const groupAlias = uniqueName("chat-subscription");
  const model = `Subscription/${groupAlias}`;
  const provider = await subscriptionProvider("codex");
  try {
    await db.orm.public.ModelGroup.create({
      alias: groupAlias,
      deployments: (relation) => relation.create([{ kind: "codex", providerId: provider.id, model: CODEX_MODEL }]),
    });

    const limited = await ok<ChatSetup>(setupRoute, { token: chatOnly.token });
    assert.ok(limited.models.some((entry) => entry.id === alias));
    assert.ok(!limited.models.some((entry) => entry.id === model));
    await refused(createRoute, { method: "POST", token: chatOnly.token, json: { model } }, 422, "VALIDATION");
    const apiChat = await ok<ChatConversation>(createRoute, { method: "POST", token: chatOnly.token, json: { model: alias } });
    await refused(
      sendRoute,
      { method: "POST", token: chatOnly.token, params: { id: apiChat.id }, json: { text: "Hello", model } },
      422,
      "VALIDATION",
    );

    const setup = await ok<ChatSetup>(setupRoute, { token });
    assert.ok(setup.models.some((entry) => entry.id === alias));
    const subscription = setup.models.find((entry) => entry.id === model);
    assert.equal(subscription?.route, "subscription");
    assert.equal(subscription.contextTokens, 128_000);
    const conversation = await ok<ChatConversation>(createRoute, { method: "POST", token, json: { model } });
    assert.equal(conversation.model, model);

    const res = await raw(sendRoute, { method: "POST", token, params: { id: conversation.id }, json: { text: "Hello" } });
    assert.equal(res.status, 200, res.status === 200 ? "" : await res.clone().text());
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
    const events = await streamReader(res).rest();
    assert.equal(events[0]?.event, "message.start");
    assert.equal((events[0]!.data as { assistant: { model: string } }).assistant.model, model);
    assert.ok(events.some((entry) => entry.event === "text.delta"));
    assert.equal(events.at(-1)?.event, "message.end");
    const answer = (events.at(-1)!.data as { message: ChatMessage }).message;
    assert.equal(answer.model, model);
    assert.equal(answer.finish, "stop");
    assert.equal(textOf(answer), "Hello from Codex.");
    assert.equal(answer.usage?.total, 12);
  } finally {
    await removeChatModel(groupAlias, provider.id);
  }
});

test("web and app keep the chosen subscription separate from the API route for the same alias", async () => {
  const { user, token } = await chatUser([P.CHAT_USE, P.PROVIDERS_READ]);
  const groupAlias = uniqueName("chat-mixed");
  const model = `Subscription/${groupAlias}`;
  const provider = await subscriptionProvider("kimi");
  try {
    await db.orm.public.ModelGroup.create({
      alias: groupAlias,
      deployments: (relation) =>
        relation.create([
          { kind: "openai_compat", providerId: ids.provider, model: "o1-mini" },
          { kind: "kimi", providerId: provider.id, model: KIMI_MODEL },
        ]),
    });
    const choices = async () => (await ok<ChatSetup>(setupRoute, { token })).models.filter((choice) => choice.label === groupAlias);
    assert.deepEqual(
      (await choices()).map(({ id, route, tools }) => [id, route, tools]),
      [
        [groupAlias, "api", false],
        [model, "subscription", true],
      ],
    );
    const { id } = await ok<ChatConversation>(createRoute, { method: "POST", token, json: { model: groupAlias } });
    const params = { id };
    const web = await webSend(user.id, id, { text: "Hello", model });
    assert.equal(web.status, 200);
    const events = await streamReader(web).rest();
    assert.equal(textOf((events.at(-1)!.data as { message: ChatMessage }).message), "Hello from the subscription.");
    assert.equal((await ok<ChatConversation>(getRoute, { token, params })).model, model);
    const followup = { method: "POST", token, params, json: { text: "Again" } };
    const continued = await streamReader(await raw(sendRoute, followup)).rest();
    assert.equal(textOf((continued.at(-1)!.data as { message: ChatMessage }).message), "Hello from the subscription.");
    const pin = await readPin("kimi", runSession({ prompt_cache_key: `${CHAT_AGENT}:${id}` }));
    assert.equal(pin?.providerId, provider.id);
    const logs = await db.orm.public.RequestLog.where({ userId: user.id, sessionId: id }).select("model", "agent", "providerId").all();
    assert.deepEqual(logs.map((row) => row.agent).sort(), [CHAT_AGENT, CHAT_AGENT, CHAT_TITLE_AGENT]);
    assert.ok(logs.every((row) => row.model === groupAlias && row.providerId === provider.id));

    await db.orm.public.ProviderConnection.where({ id: provider.id }).updateAndCount({ restricted: true });
    assert.deepEqual(
      (await choices()).map((choice) => choice.id),
      [groupAlias],
    );
    await refused(sendRoute, followup, 422, "VALIDATION");
    await refused(patchRoute, { method: "PATCH", token, params, json: { model } }, 422, "VALIDATION");
    const switched = await streamReader(await raw(sendRoute, { ...followup, json: { text: "Use API", model: groupAlias } })).rest();
    assert.equal(textOf((switched.at(-1)!.data as { message: ChatMessage }).message), "Hello from the stub.");
    const saved = await ok<ChatConversation>(getRoute, { token, params });
    assert.equal(saved.model, groupAlias);
    assert.deepEqual(
      saved.messages?.filter((message) => message.role === "assistant").map((message) => message.model),
      [model, model, groupAlias],
    );
  } finally {
    await removeChatModel(groupAlias, provider.id);
  }
});

test("conversations are created, paged, searched, read, changed, and deleted only by their owner", async () => {
  const alice = await chatUser();
  const bob = await chatUser();
  const marker = uniqueName("title").slice(-12);

  const setup = await ok<ChatSetup>(setupRoute, { token: alice.token });
  assert.ok(
    setup.models.some((model) => model.id === alias),
    "the model is offered",
  );
  assert.equal(setup.limits.maxAttachments, 10);

  const plain = await ok<ChatConversation>(createRoute, { method: "POST", token: alice.token, json: { model: alias } });
  assert.equal(plain.title, "");
  assert.equal(plain.model, alias);
  assert.equal(plain.running, false);
  assert.equal(plain.messageCount, 0);
  assert.equal("messages" in plain, false);
  assert.deepEqual(Object.keys(plain.settings).sort(), ["imageGeneration", "knowledgeIds", "reasoning", "serverIds", "system"]);

  const named = await ok<ChatConversation>(createRoute, {
    method: "POST",
    token: alice.token,
    json: { model: alias, title: `${marker} alpha`, settings: { system: "Be brief.", reasoning: "low" } },
  });
  assert.equal(named.title, `${marker} alpha`);
  assert.equal(named.settings.system, "Be brief.");
  assert.equal(named.settings.reasoning, "low");

  const unknownField = await refused(createRoute, { method: "POST", token: alice.token, json: { model: alias, bogus: 1 } }, 422, "VALIDATION");
  assert.ok(
    unknownField.errors?.some((entry) => entry.pointer === "#/bogus"),
    JSON.stringify(unknownField.errors),
  );
  const unknownParameter = await refused(listRoute, { token: alice.token, search: "?bogus=1" }, 400, "INVALID_PARAMETER");
  assert.ok(unknownParameter.errors?.length);
  await refused(
    sendRoute,
    { method: "POST", token: alice.token, params: { id: plain.id }, json: { text: "x", extra: true } },
    422,
    "VALIDATION",
  );

  const created = [plain.id, named.id];
  for (let index = created.length; index < CHAT_PAGE_SIZE + 3; index += 1) {
    created.push((await ok<ChatConversation>(createRoute, { method: "POST", token: alice.token, json: { model: alias } })).id);
  }
  const first = await ok<ChatConversationPage>(listRoute, { token: alice.token });
  assert.equal(first.rows.length, CHAT_PAGE_SIZE);
  assert.ok(first.nextCursor);
  const second = await ok<ChatConversationPage>(listRoute, {
    token: alice.token,
    search: `?cursor=${encodeURIComponent(first.nextCursor)}`,
  });
  assert.equal(second.nextCursor, null);
  const listed = [...first.rows, ...second.rows].map((row) => row.id);
  assert.equal(new Set(listed).size, listed.length, "pages never repeat a conversation");
  assert.deepEqual([...listed].sort(), [...created].sort());
  await refused(listRoute, { token: alice.token, search: "?cursor=not-a-cursor" }, 400, "INVALID_PARAMETER");
  const blank = await ok<ChatConversationPage>(listRoute, { token: alice.token, search: "?cursor=&q=" });
  assert.deepEqual(
    blank.rows.map((row) => row.id),
    first.rows.map((row) => row.id),
  );

  const found = await ok<ChatConversationPage>(listRoute, { token: alice.token, search: `?q=${encodeURIComponent(`${marker} ALPHA`)}` });
  assert.deepEqual(
    found.rows.map((row) => row.id),
    [named.id],
  );

  const renamed = await ok<ChatConversation>(patchRoute, {
    method: "PATCH",
    token: alice.token,
    params: { id: plain.id },
    json: { title: "Renamed", pinned: true, settings: { system: "Answer in English." } },
  });
  assert.equal(renamed.title, "Renamed");
  assert.equal(renamed.pinned, true);
  assert.equal(renamed.settings.system, "Answer in English.");
  assert.equal("messages" in renamed, false);
  const pinnedFirst = await ok<ChatConversationPage>(listRoute, { token: alice.token });
  assert.equal(pinnedFirst.rows[0]?.id, plain.id);

  const read = await ok<ChatConversation>(getRoute, { token: alice.token, params: { id: plain.id } });
  assert.deepEqual(read.messages, []);
  assert.equal(read.title, "Renamed");

  const foreign = { id: plain.id };
  await refused(getRoute, { token: bob.token, params: foreign }, 404, "NOT_FOUND");
  await refused(patchRoute, { method: "PATCH", token: bob.token, params: foreign, json: { pinned: false } }, 404, "NOT_FOUND");
  await refused(deleteRoute, { method: "DELETE", token: bob.token, params: foreign }, 404, "NOT_FOUND");
  await refused(sendRoute, { method: "POST", token: bob.token, params: foreign, json: { text: "Hello" } }, 404, "NOT_FOUND");
  await refused(stopRoute, { method: "POST", token: bob.token, params: foreign }, 404, "NOT_FOUND");
  assert.deepEqual((await ok<ChatConversationPage>(listRoute, { token: bob.token })).rows, []);
  assert.equal((await ok<ChatConversation>(getRoute, { token: alice.token, params: foreign })).pinned, true);

  const removed = await call(deleteRoute, { method: "DELETE", token: alice.token, params: { id: named.id } });
  assert.equal(removed.status, 204);
  assert.equal(removed.res.headers.get("cache-control"), "no-store");
  await refused(getRoute, { token: alice.token, params: { id: named.id } }, 404, "NOT_FOUND");
  await refused(deleteRoute, { method: "DELETE", token: alice.token, params: { id: named.id } }, 404, "NOT_FOUND");
});

test("attachments upload as multipart and download privately cacheable, with a preview, only for their owner", async () => {
  const alice = await chatUser();
  const bob = await chatUser();
  const bytes = await png(64, 48);

  await refused(uploadRoute, { method: "POST", token: alice.token, json: { file: "x" } }, 415, "UNSUPPORTED_MEDIA_TYPE");
  const attachment = await ok<ChatAttachment>(uploadRoute, {
    method: "POST",
    token: alice.token,
    body: upload(bytes, "pixel.png", "image/png"),
  });
  assert.equal(attachment.kind, "image");
  assert.equal(attachment.mimeType, "image/png");
  assert.equal(attachment.name, "pixel.png");
  assert.equal(attachment.size, bytes.byteLength);
  assert.deepEqual([attachment.width, attachment.height], [64, 48]);

  const full = await raw(contentRoute, { token: alice.token, params: { id: attachment.id } });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "image/png");
  assert.equal(full.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);

  const thumb = await raw(contentRoute, { token: alice.token, params: { id: attachment.id }, search: "?variant=thumb" });
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get("content-type"), "image/webp");
  assert.equal(thumb.headers.get("cache-control"), "private, max-age=86400");
  const preview = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
  assert.ok((preview.width ?? 0) <= 512 && (preview.height ?? 0) <= 512);

  await refused(contentRoute, { token: alice.token, params: { id: attachment.id }, search: "?variant=full" }, 400, "INVALID_PARAMETER");
  await refused(contentRoute, { token: alice.token, params: { id: attachment.id }, search: "?bogus=1" }, 400, "INVALID_PARAMETER");
  await refused(contentRoute, { token: bob.token, params: { id: attachment.id } }, 404, "NOT_FOUND");
  await refused(contentRoute, { token: alice.token, params: { id: uniqueName("missing") } }, 404, "NOT_FOUND");
});

test("a message streams the answer in contract order and stores it; a second send is busy; stop ends the running answer", async () => {
  const alice = await chatUser();
  const conversation = await ok<ChatConversation>(createRoute, { method: "POST", token: alice.token, json: { model: alias } });
  const target = { id: conversation.id };

  const res = await raw(sendRoute, { method: "POST", token: alice.token, params: target, json: { text: "Hello there" } });
  assert.equal(res.status, 200, res.status === 200 ? "" : await res.clone().text());
  assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
  const events = await streamReader(res).rest();
  const names = events.map((entry) => entry.event);
  assert.ok(
    names.every((name) => STREAM_EVENTS.has(name)),
    names.join(","),
  );
  assert.equal(names[0], "message.start");
  assert.equal(names.at(-1), "message.end");
  assert.equal(names.filter((name) => name === "message.end").length, 1);
  assert.equal(names.includes("error"), false, JSON.stringify(events.find((entry) => entry.event === "error")));
  const usageAt = names.indexOf("usage");
  assert.ok(names.indexOf("text.delta") > 0 && names.indexOf("text.delta") < usageAt, names.join(","));
  if (names.includes("title")) assert.ok(names.indexOf("title") > usageAt, names.join(","));

  const start = events[0]!.data as { user: ChatMessage; assistant: { id: string; model: string; createdAt: string } };
  assert.equal(start.user.role, "user");
  assert.equal(textOf(start.user), "Hello there");
  assert.equal(start.assistant.model, alias);
  const deltas = events
    .filter((entry) => entry.event === "text.delta")
    .map((entry) => String(entry.data.text))
    .join("");
  assert.equal(deltas, "Hello from the stub.");
  const usage = events[usageAt]!.data as { prompt: number; completion: number; total: number };
  assert.deepEqual([usage.prompt, usage.completion, usage.total], [7, 5, 12]);
  const stored = (events.at(-1)!.data as { message: ChatMessage }).message;
  assert.equal(stored.id, start.assistant.id);
  assert.equal(stored.role, "assistant");
  assert.equal(stored.finish, "stop");
  assert.equal(textOf(stored), "Hello from the stub.");

  const reread = await ok<ChatConversation>(getRoute, { token: alice.token, params: target });
  assert.equal(reread.running, false);
  assert.deepEqual(
    reread.messages?.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(reread.messages?.[0]?.id, start.user.id);
  assert.deepEqual(reread.messages?.[1], stored);
  assert.equal(reread.messageCount, 2);
  assert.notEqual(reread.title, "");
  assert.equal("transcript" in (reread.messages?.[1] ?? {}), false);

  const gate = hold();
  const slow = await raw(sendRoute, { method: "POST", token: alice.token, params: target, json: { text: "Take your time" } });
  assert.equal(slow.status, 200);
  const running = streamReader(slow);
  try {
    const begun = await running.until("message.start");
    assert.equal(begun[0]?.event, "message.start");
    await refused(sendRoute, { method: "POST", token: alice.token, params: target, json: { text: "Me too" } }, 409, "CHAT_BUSY");
    assert.equal((await ok<ChatConversation>(getRoute, { token: alice.token, params: target })).running, true);

    const stopped = await call(stopRoute, { method: "POST", token: alice.token, params: target });
    assert.equal(stopped.status, 204);
    const ended = await running.rest();
    const last = ended.at(-1);
    assert.equal(last?.event, "message.end");
    assert.equal((last!.data as { message: ChatMessage }).message.finish, "stopped");
  } finally {
    gate.release();
    held = null;
    await running.cancel();
  }

  const settled = await ok<ChatConversation>(getRoute, { token: alice.token, params: target });
  assert.equal(settled.running, false);
  assert.equal(settled.messages?.length, 4);
  assert.equal(settled.messages?.at(-1)?.finish, "stopped");
  const idle = await call(stopRoute, { method: "POST", token: alice.token, params: target });
  assert.equal(idle.status, 204);
});

test("an upstream refusal is the same fixed 502 problem on the app mount and on the console route, without a sign-in challenge", async () => {
  const alice = await chatUser();
  const conversation = await ok<ChatConversation>(createRoute, { method: "POST", token: alice.token, json: { model: alias } });
  const target = { id: conversation.id };
  const words = "Incorrect API key provided: sk-live-abcdef123456. See https://platform.example.test/keys.";
  const leaks = /sk-live|Incorrect|example\.test|invalid_api_key/i;
  try {
    for (const status of [401, 403]) {
      upstreamRefusal = { status, message: words };
      const answer = await call(sendRoute, { method: "POST", token: alice.token, params: target, json: { text: "Hello" } });
      assert.deepEqual([answer.status, answer.problem?.status, answer.problem?.code], [502, 502, "UPSTREAM_ERROR"]);
      assert.equal(answer.problem?.detail, CHAT_ERRORS.UPSTREAM_ERROR.detail);
      assert.equal(answer.res.headers.get("www-authenticate"), null);
      assert.equal(answer.res.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(JSON.stringify(answer.problem), leaks);

      const web = await webSend(alice.user.id, conversation.id, { text: "Hello" });
      const problem = (await web.json()) as Problem;
      assert.deepEqual([web.status, problem.code, problem.detail], [502, "UPSTREAM_ERROR", CHAT_ERRORS.UPSTREAM_ERROR.detail]);
      assert.equal(web.headers.get("content-type"), "application/problem+json");
      assert.doesNotMatch(JSON.stringify(problem), leaks);
    }
  } finally {
    upstreamRefusal = null;
  }
  const reread = await ok<ChatConversation>(getRoute, { token: alice.token, params: target });
  assert.deepEqual([reread.messageCount, reread.running, reread.messages?.length], [0, false, 0]);
});
