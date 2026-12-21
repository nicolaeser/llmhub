import {
  chatReply,
  gateway,
  gatewayRequest,
  groupRow,
  MODEL,
  resetGateway,
  UPSTREAM,
  virtualKeyRow,
  type UpstreamCall,
} from "./support/gateway-harness";
import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test, beforeEach } from "bun:test";
import { digest, seal } from "@/lib/crypto";
import { prepareBody, requestHeaders, upstreamHeaders } from "@/lib/gateway/dispatch/upstream";
import { anthropicPassthroughHeaders } from "@/lib/gateway/protocols/messages";
import { AUTO_MODE_SAFEGUARDS_BETA, CLAUDE_OAUTH_BETAS } from "@/lib/gateway/upstreams/claude";
import { sealTokens } from "@/lib/gateway/upstreams/credentials";
import type { JsonMap } from "@/types/gateway";
import type { ResolvedDeployment } from "@/types/routing";

const HOST = "https://host.test";
const TOKEN = `lhc_${"s".repeat(43)}`;
const SHARE_KEY = "share-key";
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-4-6";
const MANTLE_MODEL = "anthropic.claude-opus-4-7";
const KIMI_MODEL = "kimi-for-coding";
const UPSTREAM_KEY = "sk-ant-upstream";
const MANTLE = "https://bedrock-mantle.us-east-1.api.aws/anthropic";
const OTHER_BETA = "context-1m-2025-08-07";
const CLIENT_BETAS = `${OTHER_BETA},${AUTO_MODE_SAFEGUARDS_BETA}`;
const CLAUDE_BETAS = [...CLAUDE_OAUTH_BETAS, OTHER_BETA, AUTO_MODE_SAFEGUARDS_BETA].join(",");
const FAST_BETA = "fast-mode-2026-02-01";

const ANTHROPIC_ALIAS = "auto-anthropic";
const MANTLE_ALIAS = "auto-mantle";
const CLAUDE_ALIAS = "auto-claude";
const KIMI_ALIAS = "auto-kimi";
const GUEST_ALIAS = "auto-guest";
const HOST_ALIAS = "auto-host";
const CLAUDE_ACCOUNT = "acct-claude";
const KIMI_ACCOUNT = "acct-kimi";
const HOST_ACCOUNT = "acct-host";
const GUEST_ACCOUNT = "acct-guest";
const SIGNED_IN = new Set([CLAUDE_ACCOUNT, KIMI_ACCOUNT, HOST_ACCOUNT]);

const SAFEGUARDS = {
  version: 7,
  mode: "auto",
  rules: {
    allow: ["Run the test suite of this project"],
    soft_deny: ["Delete files outside the project folder"],
    custom: [{ text: "Never push to the main branch", source: "policy" }],
  },
  session: { cwd: "/work/project", user: "dev", git: { branch: "feature", remotes: 1, changed: 3 } },
  unknown_future_key: { nested: [1, "two", { three: null }], enabled: true },
};
const USER_ID = JSON.stringify({ device_id: "device-1", account_uuid: "", session_id: "session-1", fallback_check: 1, cc_entrypoint: "cli" });
const SYSTEM = [
  { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.346; cc_entrypoint=cli;" },
  { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
];
const BASH = { name: "Bash", description: "Run a shell command", input_schema: { type: "object", properties: { command: { type: "string" } } } };
const CLIENT_HEADERS = { "anthropic-version": "2023-06-01", "anthropic-beta": CLIENT_BETAS };

function conversation(): JsonMap[] {
  return [
    { role: "user", content: "List the files." },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_01AutoModeCheck", name: "Bash", input: { command: "ls" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01AutoModeCheck", content: "README.md" }] },
  ];
}

function autoModeBody(model: string, extra: JsonMap = {}): JsonMap {
  return {
    model,
    max_tokens: 1024,
    system: SYSTEM,
    tools: [BASH],
    messages: conversation(),
    metadata: { user_id: USER_ID },
    safeguards: SAFEGUARDS,
    ...extra,
  };
}

function nativeBody(model: string, stream: boolean): JsonMap {
  return { ...autoModeBody(model), stream };
}

function passthrough(headers: Record<string, string>): Record<string, string> {
  return anthropicPassthroughHeaders(new Headers(headers));
}

type ProviderRow = NonNullable<ResolvedDeployment["provider"]>;

function providerRow(id: string, kind: string, change: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id,
    kind,
    baseUrl: "",
    apiKey: "",
    zdr: false,
    retentionDays: null,
    region: "",
    noTraining: false,
    enabled: true,
    restricted: false,
    internal: false,
    maxConcurrency: null,
    adaptiveConcurrency: false,
    assignments: [],
    login: { status: "active" },
    ...change,
  };
}

function useGroup(alias: string, kind: string, model: string, provider: ProviderRow): void {
  gateway.groups.set(
    alias,
    groupRow(alias, {
      vendor: "",
      strategy: "least_inflight",
      deployments: [
        {
          id: `${alias}-route`,
          kind,
          baseUrl: provider.baseUrl,
          model,
          weight: 1,
          costInput: 0,
          costOutput: 0,
          providerId: provider.id,
          provider,
        },
      ],
    }),
  );
}

function deployment(kind: string, model: string, change: Partial<ResolvedDeployment> = {}): ResolvedDeployment {
  return {
    id: `${kind}-route`,
    kind,
    base_url: UPSTREAM,
    model,
    weight: 1,
    cost_input_per_1k: 0,
    cost_output_per_1k: 0,
    provider_id: `${kind}-provider`,
    ...change,
  };
}

function mirroredDeployment(kind: string, model: string): ResolvedDeployment {
  const base = `${HOST}/api/connect/v1`;
  return deployment(kind, model, {
    base_url: base,
    provider: {
      ...providerRow(`mirrored-${kind}`, kind, { baseUrl: base, login: null }),
      connect: {
        linkId: "link-1",
        remoteId: `remote-${kind}`,
        status: "active",
        requireNoLogging: false,
        requireNoPii: false,
        held: false,
        holdReason: "none",
      },
    },
  });
}

function messageReply(model: string): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "done" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 2 },
  });
}

function streamReply(model: string): Response {
  const events: [string, JsonMap][] = [
    [
      "message_start",
      {
        type: "message_start",
        message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage: { input_tokens: 5, output_tokens: 0 } },
      },
    ],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

async function connectHop(call: UpstreamCall): Promise<Response> {
  const path = new URL(call.url).pathname;
  const handler =
    path === "/api/connect/v1/messages/count_tokens"
      ? (await import("@/app/api/connect/v1/messages/count_tokens/route")).POST
      : (await import("@/app/api/connect/v1/messages/route")).POST;
  return handler(new Request(call.url, { method: "POST", headers: call.headers, body: JSON.stringify(call.body) }));
}

function reply(call: UpstreamCall): Response | Promise<Response> {
  const url = new URL(call.url);
  if (url.origin === new URL(HOST).origin) return connectHop(call);
  if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 42 });
  if (url.pathname.endsWith("/chat/completions")) return chatReply("ok");
  const model = typeof call.body?.model === "string" ? call.body.model : "";
  return call.body?.stream === true ? streamReply(model) : messageReply(model);
}

function shorthand(call: DbCall): Record<string, unknown> {
  return Object.assign({}, ...call.where.filter((where) => !("op" in (where as object)) && !("fn" in (where as object))));
}

function loginRow(providerId: string) {
  return {
    providerId,
    account: `${providerId}-account`,
    plan: "max",
    tokens: sealTokens({ access: `${providerId}-access`, refresh: `${providerId}-refresh`, accountId: "", residency: "" }),
    expiresAt: new Date(Date.now() + 86_400_000),
    status: "active",
    version: 1,
    refreshedAt: new Date(),
    retryAt: null,
    failures: 0,
  };
}

function shareRow() {
  return {
    id: "share-1",
    label: "Peer",
    keyId: SHARE_KEY,
    enabled: true,
    usageCeiling: 100,
    allowApi: false,
    confirmedAt: new Date("2026-12-01T00:00:00.000Z"),
    accounts: [{ providerId: HOST_ACCOUNT, provider: { kind: "claude", internal: false } }],
  };
}

function install(): void {
  recordedDb.handlers = {
    VirtualKey: {
      first: (call) => {
        const where = shorthand(call);
        if (where.id === SHARE_KEY) {
          return virtualKeyRow({
            id: SHARE_KEY,
            prefix: "lhc-test",
            keyAlias: "LLM Hub Connect: Peer",
            userId: null,
            accountIds: [],
            maxBudget: "25",
          });
        }
        return "id" in where ? null : gateway.key;
      },
    },
    ConnectShare: {
      first: (call) => (shorthand(call).secretHash === digest(TOKEN) ? shareRow() : null),
      updateAndCount: () => 1,
    },
    ConnectLink: { first: () => ({ token: seal(TOKEN), status: "active" }), all: () => [] },
    ConnectAccount: { all: () => [{ providerId: GUEST_ACCOUNT, linkId: "link-1", remoteId: HOST_ACCOUNT, status: "active" }] },
    Deployment: {
      all: (call) => {
        const where = shorthand(call);
        return where.providerId === HOST_ACCOUNT && where.model === OPUS
          ? [{ groupAlias: HOST_ALIAS, group: { strategy: "least_inflight" } }]
          : [];
      },
    },
    ProviderLogin: {
      first: (call) => {
        const providerId = String(shorthand(call).providerId);
        return SIGNED_IN.has(providerId) ? loginRow(providerId) : null;
      },
    },
  };
}

function upstreamCalls(host: string): UpstreamCall[] {
  return gateway.upstream.filter((call) => new URL(call.url).origin === new URL(host).origin);
}

function onlyCall(host: string): UpstreamCall {
  const calls = upstreamCalls(host);
  assert.equal(calls.length, 1, calls.map((call) => call.url).join(", "));
  return calls[0]!;
}

beforeEach(async () => {
  resetGateway();
  gateway.reply = reply;
  useGroup(
    ANTHROPIC_ALIAS,
    "anthropic",
    SONNET,
    providerRow("acct-anthropic", "anthropic", { baseUrl: UPSTREAM, apiKey: seal(UPSTREAM_KEY), login: null }),
  );
  useGroup(
    MANTLE_ALIAS,
    "anthropic",
    MANTLE_MODEL,
    providerRow("acct-mantle", "anthropic", { baseUrl: MANTLE, apiKey: seal(UPSTREAM_KEY), login: null }),
  );
  useGroup(CLAUDE_ALIAS, "claude", OPUS, providerRow(CLAUDE_ACCOUNT, "claude"));
  useGroup(KIMI_ALIAS, "kimi", KIMI_MODEL, providerRow(KIMI_ACCOUNT, "kimi"));
  useGroup(GUEST_ALIAS, "claude", OPUS, providerRow(GUEST_ACCOUNT, "claude", { baseUrl: `${HOST}/api/connect/v1`, login: null }));
  useGroup(HOST_ALIAS, "claude", OPUS, providerRow(HOST_ACCOUNT, "claude"));
  install();
  const { forgetConnectShares } = await import("@/lib/gateway/access/connect-gate");
  const { forgetConnectLink } = await import("@/lib/gateway/upstreams/connect");
  const { forgetConnectRoutes } = await import("@/lib/gateway/endpoints/connect-routes");
  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");
  const { clearCooldowns } = await import("@/lib/gateway/routing/provider-health");
  const { forgetPins } = await import("@/lib/gateway/routing/account-affinity");
  forgetConnectAccounts();
  forgetConnectShares();
  forgetConnectRoutes();
  forgetConnectLink("link-1");
  forgetPins();
  await clearCooldowns([ANTHROPIC_ALIAS, MANTLE_ALIAS, CLAUDE_ALIAS, KIMI_ALIAS, GUEST_ALIAS, HOST_ALIAS].map((alias) => `${alias}-route`));
});

test("an Anthropic API deployment receives the auto mode beta, safeguards, user id, and tool ids exactly as sent", async () => {
  const { POST } = await import("@/app/api/v1/messages/route");
  for (const stream of [false, true]) {
    gateway.upstream.length = 0;
    const res = await POST(gatewayRequest("/api/v1/messages", { ...autoModeBody(ANTHROPIC_ALIAS), stream }, CLIENT_HEADERS));
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    const call = onlyCall(UPSTREAM);
    assert.equal(call.url, "https://upstream.test/v1/messages");
    assert.equal(call.headers["anthropic-beta"], CLIENT_BETAS);
    assert.equal(call.headers["x-api-key"], UPSTREAM_KEY);
    assert.deepEqual(call.body, nativeBody(SONNET, stream));
  }
});

test("a Bedrock Mantle deployment gets the pair in Messages form, never as an InvokeModel body array", async () => {
  const { POST } = await import("@/app/api/v1/messages/route");
  const res = await POST(gatewayRequest("/api/v1/messages", autoModeBody(MANTLE_ALIAS), CLIENT_HEADERS));
  assert.equal(res.status, 200, await res.clone().text());
  const call = onlyCall(MANTLE);
  assert.equal(call.url, `${MANTLE}/v1/messages`);
  assert.equal(call.headers["anthropic-beta"], CLIENT_BETAS);
  assert.deepEqual(call.body?.safeguards, SAFEGUARDS);
  assert.deepEqual(call.body?.metadata, { user_id: USER_ID });
  assert.equal("anthropic_beta" in (call.body ?? {}), false);
});

test("a Claude subscription account keeps the client's betas after its OAuth betas and the body unchanged", async () => {
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  for (const stream of [false, true]) {
    gateway.upstream.length = 0;
    const res = await POST(gatewayRequest("/api/subscription/v1/messages", { ...autoModeBody(CLAUDE_ALIAS), stream }, CLIENT_HEADERS));
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    const call = onlyCall("https://api.anthropic.com");
    assert.equal(call.url, "https://api.anthropic.com/v1/messages");
    assert.equal(call.headers["anthropic-beta"], CLAUDE_BETAS);
    assert.equal(call.headers.authorization, `Bearer ${CLAUDE_ACCOUNT}-access`);
    assert.deepEqual(call.body, nativeBody(OPUS, stream));
  }
});

test("fast mode adds its beta next to the auto mode beta instead of replacing the client's betas", async () => {
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  for (const stream of [false, true]) {
    gateway.upstream.length = 0;
    const res = await POST(
      gatewayRequest("/api/subscription/v1/messages", { ...autoModeBody(CLAUDE_ALIAS, { speed: "fast" }), stream }, CLIENT_HEADERS),
    );
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    const call = onlyCall("https://api.anthropic.com");
    assert.equal(call.headers["anthropic-beta"], `${CLAUDE_BETAS},${FAST_BETA}`);
    assert.equal(call.body?.speed, "fast");
    assert.deepEqual(call.body?.safeguards, SAFEGUARDS);
  }
  const anthropic = requestHeaders(
    deployment("anthropic", OPUS),
    { key: UPSTREAM_KEY, headers: {} },
    autoModeBody(OPUS, { speed: "fast" }),
    "",
    passthrough(CLIENT_HEADERS),
  );
  assert.equal(anthropic["anthropic-beta"], `${CLIENT_BETAS},${FAST_BETA}`);
});

test("count_tokens forwards the beta but keeps the safeguards field out of the counted body", async () => {
  const { POST } = await import("@/app/api/v1/messages/count_tokens/route");
  const res = await POST(gatewayRequest("/api/v1/messages/count_tokens", autoModeBody(ANTHROPIC_ALIAS), CLIENT_HEADERS));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { input_tokens: 42 });
  const call = onlyCall(UPSTREAM);
  assert.equal(call.url, "https://upstream.test/v1/messages/count_tokens");
  assert.equal(call.headers["anthropic-beta"], CLIENT_BETAS);
  assert.deepEqual(call.body, { model: SONNET, system: SYSTEM, tools: [BASH], messages: conversation() });
});

test("both Connect hops carry the beta and the body, and the sharing hub forwards them to Claude", async () => {
  const messagesRoute = await import("@/app/api/subscription/v1/messages/route");
  const res = await messagesRoute.POST(gatewayRequest("/api/subscription/v1/messages", autoModeBody(GUEST_ALIAS), CLIENT_HEADERS));
  assert.equal(res.status, 200, await res.clone().text());
  const toHost = onlyCall(HOST);
  assert.equal(toHost.url, `${HOST}/api/connect/v1/messages`);
  assert.equal(toHost.headers["anthropic-beta"], CLIENT_BETAS);
  assert.equal(toHost.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(toHost.body, nativeBody(OPUS, false));
  const toVendor = onlyCall("https://api.anthropic.com");
  assert.equal(toVendor.url, "https://api.anthropic.com/v1/messages");
  assert.equal(toVendor.headers["anthropic-beta"], CLAUDE_BETAS);
  assert.equal(toVendor.headers.authorization, `Bearer ${HOST_ACCOUNT}-access`);
  assert.deepEqual(toVendor.body, nativeBody(OPUS, false));

  gateway.upstream.length = 0;
  const countRoute = await import("@/app/api/subscription/v1/messages/count_tokens/route");
  const counted = await countRoute.POST(gatewayRequest("/api/subscription/v1/messages/count_tokens", autoModeBody(GUEST_ALIAS), CLIENT_HEADERS));
  assert.equal(counted.status, 200, await counted.clone().text());
  assert.deepEqual(await counted.json(), { input_tokens: 42 });
  for (const call of [onlyCall(HOST), onlyCall("https://api.anthropic.com")]) {
    assert.match(new URL(call.url).pathname, /\/messages\/count_tokens$/);
    assert.match(call.headers["anthropic-beta"] ?? "", new RegExp(`(^|,)${AUTO_MODE_SAFEGUARDS_BETA}($|,)`));
    assert.equal(call.body?.safeguards, undefined);
  }
});

test("Kimi Code gets neither the safeguards field nor any dangerous-tool-use beta, and keeps the user id", async () => {
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  for (const stream of [false, true]) {
    gateway.upstream.length = 0;
    const res = await POST(gatewayRequest("/api/subscription/v1/messages", { ...autoModeBody(KIMI_ALIAS), stream }, CLIENT_HEADERS));
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    const call = onlyCall("https://api.kimi.com");
    assert.equal(call.url, "https://api.kimi.com/coding/v1/messages");
    assert.equal(call.headers["anthropic-beta"], OTHER_BETA);
    const expected = nativeBody(KIMI_MODEL, stream);
    delete expected.safeguards;
    assert.deepEqual(call.body, expected);
  }
  gateway.upstream.length = 0;
  const only = await POST(
    gatewayRequest("/api/subscription/v1/messages", autoModeBody(KIMI_ALIAS), { "anthropic-beta": AUTO_MODE_SAFEGUARDS_BETA }),
  );
  assert.equal(only.status, 200, await only.clone().text());
  assert.equal("anthropic-beta" in onlyCall("https://api.kimi.com").headers, false);
});

test("a translated route drops the pair instead of refusing the request", async () => {
  const { POST } = await import("@/app/api/v1/messages/route");
  const res = await POST(gatewayRequest("/api/v1/messages", autoModeBody(MODEL), CLIENT_HEADERS));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(((await res.json()) as { type: string }).type, "message");
  const call = onlyCall(UPSTREAM);
  assert.equal(call.url, "https://upstream.test/v1/chat/completions");
  assert.equal("anthropic-beta" in call.headers, false);
  assert.equal("safeguards" in (call.body ?? {}), false);
});

test("only Claude-serving kinds keep the pair, also on the hop to another hub and for later beta versions", () => {
  const future = `${OTHER_BETA}, dangerous-tool-use-2027-05-05`;
  const client = passthrough({ "anthropic-beta": CLIENT_BETAS });
  const body = { ...autoModeBody("alias"), stream: true };
  for (const dep of [
    deployment("anthropic", SONNET),
    deployment("vertex", SONNET),
    mirroredDeployment("claude", OPUS),
    mirroredDeployment("anthropic", SONNET),
  ]) {
    assert.equal(upstreamHeaders(dep, { key: "credential", headers: {} }, client)["anthropic-beta"], CLIENT_BETAS, `${dep.kind} ${dep.id}`);
  }
  for (const dep of [mirroredDeployment("claude", OPUS), mirroredDeployment("anthropic", SONNET), deployment("anthropic", SONNET)]) {
    assert.deepEqual(prepareBody(dep, "/v1/messages", body).safeguards, SAFEGUARDS, dep.id);
  }
  const kinds = ["kimi", "kimi_ai", "openai", "openrouter", "codex", "moonshot", "xai"];
  for (const dep of [...kinds.map((kind) => deployment(kind, "model-x")), mirroredDeployment("kimi", KIMI_MODEL)]) {
    const label = `${dep.kind} ${dep.id}`;
    const auth = { key: "credential", headers: {} };
    assert.equal(upstreamHeaders(dep, auth, client)["anthropic-beta"], OTHER_BETA, label);
    assert.equal(upstreamHeaders(dep, auth, passthrough({ "anthropic-beta": future }))["anthropic-beta"], OTHER_BETA, label);
    assert.equal("anthropic-beta" in upstreamHeaders(dep, auth, passthrough({ "anthropic-beta": AUTO_MODE_SAFEGUARDS_BETA })), false, label);
    assert.equal("safeguards" in prepareBody(dep, "/v1/messages", body), false, label);
    assert.equal(
      "safeguards" in prepareBody(dep, "/chat/completions", { model: "x", messages: [{ role: "user", content: "hi" }], safeguards: SAFEGUARDS }),
      false,
      label,
    );
  }
});
