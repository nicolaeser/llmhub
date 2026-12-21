import assert from "node:assert/strict";
import { test, beforeEach } from "bun:test";
import { API_KEY, chatReply, gateway, groupRow, resetGateway, UPSTREAM, virtualKeyRow } from "./support/gateway-harness";
import { recordedDb, type DbCall } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";
import { digest, seal } from "@/lib/crypto";
import { sealTokens } from "@/lib/gateway/upstreams/credentials";
import { connectStateSchema } from "@/schemas/connect";
import type { JsonMap } from "@/types/gateway";

type Call = { url: string; headers: Record<string, string>; body: JsonMap | null; redirect?: string };

type StateAnswer = {
  protocol: number;
  logging?: { content: boolean };
  share: { id: string; enabled: boolean; usageCeiling: number };
  accounts: {
    id: string;
    kind: string;
    account: string;
    plan: string;
    status: string;
    models: { id: string }[];
    limits: {
      windows: { scope: string; usedPercent: number; limitReached: boolean }[];
      credits: unknown;
      resetCredits: unknown;
      extraUsage: unknown;
    } | null;
  }[];
};

const HOST = "https://host.test";
const TOKEN = `lhc_${"b".repeat(43)}`;
const INVITE = `lhc_${"i".repeat(43)}`;
const HOST_OAUTH = "host-oauth-access-token";
const HOST_ACCOUNT = "acct-host";
const OTHER_ACCOUNT = "acct-private";
const GUEST_ACCOUNT = "acct-guest";
const SHARE_KEY = "share-key";
const UPSTREAM_MODEL = "claude-sonnet-5-5";
const HOST_ALIAS = "host-sonnet";
const GUEST_ALIAS = "guest-sonnet";
const ANTHROPIC = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_API = "https://api.anthropic.test/v1/messages";
const HOST_API = "acct-host-api";
const GUEST_API = "acct-guest-api";
const GUEST_API_ALIAS = "guest-api-sonnet";
const SHARED_API_KEY = "shared-provider-credential";

const calls: Call[] = [];
let anthropic: (call: Call) => Response = messageReply;
let share = shareRow();
let routing: unknown[] = [];
let shareKeyOwner: string | null = null;
let hostDown = false;
let mirroredStatus = "active";
let shareKeyLogs = false;
let shareKeyBudget = "25";
let linkLogging: {
  requireNoLogging: boolean;
  hostLogsContent: boolean | null;
  requireNoPii?: boolean;
  hostInspectsPii?: boolean | null;
} | null = null;
let hostAliases = [{ groupAlias: HOST_ALIAS, group: { strategy: "least_inflight" } }];
let snapshots: unknown[] = [];
let hostCeiling = 100;

function provider(id: string, change: Record<string, unknown> = {}) {
  return {
    id,
    kind: "claude",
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

function route(id: string, providerRow: ReturnType<typeof provider>, kind = "claude") {
  return {
    id,
    kind,
    baseUrl: providerRow.baseUrl,
    model: UPSTREAM_MODEL,
    weight: 1,
    costInput: 0.003,
    costOutput: 0.015,
    providerId: providerRow.id,
    provider: providerRow,
  };
}

function shareRow(change: Record<string, unknown> = {}) {
  return {
    id: "share-1",
    label: "Robin",
    keyId: SHARE_KEY,
    enabled: true,
    usageCeiling: 100,
    allowApi: false,
    confirmedAt: new Date("2026-11-30T12:00:00.000Z"),
    accounts: [{ providerId: HOST_ACCOUNT, provider: { kind: "claude", internal: false } }],
    ...change,
  };
}

function messageReply(): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: UPSTREAM_MODEL,
    content: [{ type: "text", text: "hello from the shared account" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 11, output_tokens: 7 },
  });
}

const STREAM_EVENTS: [string, JsonMap][] = [
  [
    "message_start",
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: UPSTREAM_MODEL,
        content: [],
        usage: { input_tokens: 11, output_tokens: 0 },
      },
    },
  ],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }],
  ["message_stop", { type: "message_stop" }],
];

function streamReply(events = STREAM_EVENTS): Response {
  const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function limited(): Response {
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." } },
    { status: 429, headers: { "retry-after": "3600" } },
  );
}

function mirrored() {
  return provider(GUEST_ACCOUNT, { baseUrl: `${HOST}/api/connect/v1`, login: null });
}

function guestGroup() {
  return groupRow(GUEST_ALIAS, { vendor: "anthropic", deployments: [route("guest-route", mirrored())] });
}

function hostGroup(extra: unknown[] = []) {
  return groupRow(HOST_ALIAS, {
    vendor: "anthropic",
    deployments: [route("host-route", provider(HOST_ACCOUNT, { usageCeiling: hostCeiling })), ...extra],
  });
}

async function hostHandler(url: string): Promise<(req: Request) => Promise<Response>> {
  const path = new URL(url).pathname;
  if (path === "/api/connect/v1/messages") return (await import("@/app/api/connect/v1/messages/route")).POST;
  if (path === "/api/connect/v1/chat/completions") return (await import("@/app/api/connect/v1/chat/completions/route")).POST;
  if (path === "/api/connect/v1/systemone") return (await import("@/app/api/connect/v1/systemone/route")).POST;
  if (path === "/api/connect/v1/messages/count_tokens") {
    return (await import("@/app/api/connect/v1/messages/count_tokens/route")).POST;
  }
  if (path === "/api/connect/v1/state") return (await import("@/app/api/connect/v1/state/route")).GET;
  if (path === "/api/connect/v1/claim") return (await import("@/app/api/connect/v1/claim/route")).POST;
  throw new Error(`no connect route for ${path}`);
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const parsedUrl = new URL(url);
  const hostOrigin = new URL(HOST).origin;
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as JsonMap) : null;
  const call = { url, headers, body, redirect: init?.redirect };
  calls.push(call);
  if (hostDown && parsedUrl.origin === hostOrigin) throw new TypeError("fetch failed");
  if (parsedUrl.origin === hostOrigin && parsedUrl.pathname.startsWith("/api/connect/")) {
    const handle = await hostHandler(url);
    return handle(new Request(url, { method: init?.method ?? "POST", headers: init?.headers, body: init?.body as string | undefined }));
  }
  if (url === ANTHROPIC || url === ANTHROPIC_API || url === `${ANTHROPIC_API}/count_tokens`) return anthropic(call);
  if (url === `${UPSTREAM}/systemone`) return gateway.reply(call);
  if (parsedUrl.origin === new URL(UPSTREAM).origin) return chatReply("ok");
  throw new Error(`unexpected upstream call to ${url}`);
}) as typeof fetch;

function shorthand(call: DbCall): Record<string, unknown> {
  return Object.assign({}, ...call.where.filter((where) => !("op" in (where as object)) && !("fn" in (where as object))));
}

function hostProvider() {
  return {
    id: HOST_ACCOUNT,
    name: "Claude Max",
    kind: "claude",
    enabled: true,
    discovered: [
      { id: UPSTREAM_MODEL, name: "Claude Sonnet 5.5", ownedBy: "anthropic", contextLength: 1_000_000 },
      { id: "claude-unrouted", name: "Not routed here", ownedBy: "anthropic", contextLength: 200_000 },
    ],
    usageCeiling: hostCeiling,
    login: { account: "nico@example.test", plan: "max", status: "active" },
    limitSnapshot: snapshots.length ? snapshots[0] : null,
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
            keyAlias: "LLM Hub Connect: Robin",
            userId: shareKeyOwner,
            accountIds: [],
            logContent: shareKeyLogs,
            maxBudget: shareKeyBudget,
          });
        }
        return "id" in where ? null : gateway.key;
      },
    },
    ConnectShare: {
      first: (call) => {
        const where = shorthand(call);
        return where.secretHash === digest(TOKEN) || where.tokenHash === digest(INVITE) ? share : null;
      },
      updateAndCount: () => 1,
    },
    ConnectLink: {
      first: () => ({ token: seal(TOKEN), status: "active" }),
      all: () =>
        linkLogging
          ? [
              {
                id: "link-1",
                requireNoLogging: linkLogging.requireNoLogging,
                hostLogsContent: linkLogging.hostLogsContent,
                requireNoPii: linkLogging.requireNoPii ?? false,
                hostInspectsPii: linkLogging.hostInspectsPii ?? null,
              },
            ]
          : [],
    },
    Deployment: {
      all: (call) => {
        const where = shorthand(call);
        if ((where.providerId === HOST_ACCOUNT || where.providerId === HOST_API) && where.model === UPSTREAM_MODEL) return hostAliases;
        const served = { providerId: HOST_ACCOUNT, model: UPSTREAM_MODEL, groupAlias: HOST_ALIAS, group: { enabled: true } };
        return "providerId" in where || !matchesWhere(served, call.where)
          ? []
          : [{ providerId: HOST_ACCOUNT, model: UPSTREAM_MODEL, groupAlias: HOST_ALIAS }];
      },
    },
    ProviderConnection: {
      all: (call) => (matchesWhere(hostProvider(), call.where) ? [hostProvider()] : []),
    },
    ProviderLogin: {
      first: (call) => {
        const providerId = shorthand(call).providerId;
        return providerId === HOST_ACCOUNT || providerId === OTHER_ACCOUNT
          ? {
              providerId,
              account: "nico@example.test",
              plan: "max",
              tokens: sealTokens({ access: HOST_OAUTH, refresh: "refresh", accountId: "", residency: "" }),
              expiresAt: new Date(Date.now() + 30 * 86_400_000),
              status: "active",
              version: 1,
              refreshedAt: new Date(),
              retryAt: null,
              failures: 0,
            }
          : null;
      },
    },
    AccountRouting: { all: () => routing },
    ConnectAccount: {
      all: () => [
        { providerId: GUEST_ACCOUNT, linkId: "link-1", remoteId: HOST_ACCOUNT, status: mirroredStatus },
        { providerId: GUEST_API, linkId: "link-1", remoteId: HOST_API, status: mirroredStatus },
      ],
    },
    ProviderLimitSnapshot: { all: () => snapshots },
  };
}

function guestRequest(path: string, body: JsonMap, headers: Record<string, string> = {}): Request {
  return new Request(`http://guest.local${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function connectRequest(path: string, body: JsonMap | null, headers: Record<string, string> = {}): Request {
  return new Request(`${HOST}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      "x-llmhub-connect-account": HOST_ACCOUNT,
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function messages(model: string): JsonMap {
  return { model, max_tokens: 64, messages: [{ role: "user", content: "hi" }] };
}

function logged(): { keyId: string; providerId: string; status: number; promptTokens: number; completionTokens: number }[] {
  return recordedDb
    .called("RequestLog", "create")
    .map((call) => call.data as { keyId: string; providerId: string; status: number; promptTokens: number; completionTokens: number });
}

async function waitForLogs(count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && logged().length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
}

async function started(loads: unknown[], count: number): Promise<void> {
  for (let turn = 0; turn < 500 && loads.length < count; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loads.length, count);
}

beforeEach(async () => {
  resetGateway();
  calls.length = 0;
  anthropic = messageReply;
  share = shareRow();
  routing = [];
  snapshots = [];
  hostCeiling = 100;
  shareKeyOwner = null;
  hostDown = false;
  mirroredStatus = "active";
  shareKeyLogs = false;
  shareKeyBudget = "25";
  linkLogging = null;
  hostAliases = [{ groupAlias: HOST_ALIAS, group: { strategy: "least_inflight" } }];
  gateway.groups.set(GUEST_ALIAS, guestGroup());
  gateway.groups.set(HOST_ALIAS, hostGroup());
  install();
  const { forgetConnectShares } = await import("@/lib/gateway/access/connect-gate");
  const { forgetConnectLink } = await import("@/lib/gateway/upstreams/connect");
  const { clearCooldowns } = await import("@/lib/gateway/routing/provider-health");
  const { forgetConnectRoutes } = await import("@/lib/gateway/endpoints/connect-routes");
  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");
  forgetConnectAccounts();
  forgetConnectShares();
  forgetConnectRoutes();
  forgetConnectLink("link-1");
  await clearCooldowns([
    "guest-route",
    "guest-api-route",
    "host-route",
    "host-api-route",
    "host-shared-api-route",
    "host-private-api-route",
    "host-opus-route",
    "fast-route",
    "own-route",
  ]);
  const { forgetPins } = await import("@/lib/gateway/routing/account-affinity");
  forgetPins();
});

test("a request on the connected hub runs through the sharing hub, which alone holds the sign-in", async () => {
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 200);
  const json = (await res.json()) as { model: string; content: { text: string }[]; usage: { input_tokens: number; output_tokens: number } };
  assert.equal(json.model, GUEST_ALIAS);
  assert.equal(json.content[0]?.text, "hello from the shared account");
  assert.deepEqual([json.usage.input_tokens, json.usage.output_tokens], [11, 7]);

  assert.deepEqual(
    calls.map((call) => call.url),
    [`${HOST}/api/connect/v1/messages`, ANTHROPIC],
  );
  const [toHost, toVendor] = calls;
  assert.equal(toHost?.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual([toHost?.redirect, toVendor?.redirect], ["error", undefined]);
  assert.equal(toHost?.headers["x-llmhub-connect-account"], HOST_ACCOUNT);
  assert.equal(toHost?.body?.model, UPSTREAM_MODEL);
  assert.equal(JSON.stringify(toHost).includes(HOST_OAUTH), false);
  assert.equal(toVendor?.headers.authorization, `Bearer ${HOST_OAUTH}`);
  assert.equal(JSON.stringify(toVendor).includes(TOKEN), false);
  assert.equal(JSON.stringify(toVendor).includes(API_KEY), false);
  assert.equal(
    Object.keys(toVendor?.headers ?? {}).some((name) => name.startsWith("x-llmhub-")),
    false,
  );
  assert.equal(toVendor?.body?.model, UPSTREAM_MODEL);

  await waitForLogs(2);
  const rows = logged();
  assert.deepEqual(
    rows.map((row) => [row.keyId, row.providerId, row.status, row.promptTokens, row.completionTokens]).sort(),
    [
      [gateway.key.id, GUEST_ACCOUNT, 200, 11, 7],
      [SHARE_KEY, HOST_ACCOUNT, 200, 11, 7],
    ].sort(),
  );
});

test("chat completions take the same way and come back as chat completions", async () => {
  const { POST } = await import("@/app/api/subscription/v1/chat/completions/route");
  const res = await POST(
    guestRequest("/api/subscription/v1/chat/completions", { model: GUEST_ALIAS, messages: [{ role: "user", content: "hi" }] }),
  );
  assert.equal(res.status, 200);
  const json = (await res.json()) as { model: string; choices: { message: { content: string } }[]; usage: { prompt_tokens: number } };
  assert.equal(json.model, GUEST_ALIAS);
  assert.equal(json.choices[0]?.message.content, "hello from the shared account");
  assert.equal(json.usage.prompt_tokens, 11);
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${HOST}/api/connect/v1/chat/completions`, ANTHROPIC],
  );
  assert.equal(calls[0]?.body?.model, UPSTREAM_MODEL);
  assert.equal(Array.isArray(calls[0]?.body?.messages), true);
  assert.equal(calls[1]?.headers.authorization, `Bearer ${HOST_OAUTH}`);
});

test("a usage limit at the sharing hub reaches the connected hub as a limit with its reset", async () => {
  anthropic = limited;
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 429);
  const retry = Number(res.headers.get("retry-after"));
  assert.ok(retry > 3000 && retry <= 3700, `retry-after ${retry}`);
  assert.equal(calls.filter((call) => call.url === ANTHROPIC).length, 1);
});

test("the connect surface accepts connect tokens only", async () => {
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const missing = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { authorization: "" }));
  assert.equal(missing.status, 401);
  const apiKey = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { authorization: `Bearer ${API_KEY}` }));
  assert.equal(apiKey.status, 401);
  const unknown = await POST(
    connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { authorization: `Bearer lhc_${"z".repeat(43)}` }),
  );
  assert.equal(unknown.status, 401);
  assert.deepEqual(calls, []);
});

test("connect tokens do not work on the API key surfaces", async () => {
  const { POST: subscription } = await import("@/app/api/subscription/v1/messages/route");
  const { POST: api } = await import("@/app/api/v1/chat/completions/route");
  const first = await subscription(guestRequest("/api/subscription/v1/messages", messages(HOST_ALIAS), { authorization: `Bearer ${TOKEN}` }));
  const second = await api(
    guestRequest(
      "/api/v1/chat/completions",
      { model: HOST_ALIAS, messages: [{ role: "user", content: "hi" }] },
      { authorization: `Bearer ${TOKEN}` },
    ),
  );
  assert.deepEqual([first.status, second.status], [401, 401]);
  assert.deepEqual(recordedDb.called("VirtualKey"), []);
  assert.deepEqual(calls, []);
});

test("a hub reaches only the accounts shared with it", async () => {
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const other = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "x-llmhub-connect-account": OTHER_ACCOUNT }));
  assert.equal(other.status, 403);
  const none = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "x-llmhub-connect-account": "" }));
  assert.equal(none.status, 403);
  assert.deepEqual(calls, []);
});

test("a paused share refuses requests but still answers its state", async () => {
  share = shareRow({ enabled: false });
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 403);
  assert.deepEqual(calls, []);
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const state = (await (await GET(connectRequest("/api/connect/v1/state", null))).json()) as StateAnswer;
  assert.equal(state.share.enabled, false);
  assert.deepEqual(
    state.accounts.map((account) => account.status),
    ["paused"],
  );
});

test("the state names shared accounts with a masked sign-in, their routed models, and limits as the share allows", async () => {
  share = shareRow({ usageCeiling: 50 });
  const reset = new Date(Date.now() + 3_600_000).toISOString();
  snapshots = [
    {
      providerId: HOST_ACCOUNT,
      fetchedAt: new Date(),
      limits: {
        plan: "max",
        windows: [
          { scope: "", usedPercent: 20, windowSeconds: 18_000, resetsAt: reset, limitReached: false },
          { scope: "Opus", usedPercent: 55, windowSeconds: 604_800, resetsAt: reset, limitReached: false },
        ],
        credits: { unlimited: false, balance: "12.50" },
        resetCredits: { available: 2, applicable: 1 },
        extraUsage: { usedCents: 100, limitCents: 5000, percent: 2 },
        fetchedAt: new Date().toISOString(),
      },
    },
  ];
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const res = await GET(
    connectRequest("/api/connect/v1/state", null, { "x-llmhub-connect-hub": "hub.robin.test", "x-llmhub-connect-version": "0.1.0" }),
  );
  assert.equal(res.status, 200);
  const state = (await res.json()) as StateAnswer;
  assert.equal(state.protocol, 1);
  const body = JSON.stringify(state);
  assert.deepEqual(state.share, { id: "share-1", enabled: true, usageCeiling: 50 });
  assert.deepEqual(state.logging, { content: false, pii: true });
  assert.equal(body.includes("Claude Max"), false);
  assert.equal(body.includes("Robin"), false);
  const [account] = state.accounts;
  assert.equal(account?.id, HOST_ACCOUNT);
  assert.equal(account?.account, "ni***@example.test");
  assert.equal(account?.status, "active");
  assert.deepEqual(
    account?.models.map((model) => model.id),
    [UPSTREAM_MODEL],
  );
  assert.deepEqual(
    account?.limits?.windows.map((window) => [window.scope, window.usedPercent, window.limitReached]),
    [
      ["", 40, false],
      ["Opus", 100, true],
    ],
  );
  assert.equal(account?.limits?.credits, null);
  assert.equal(account?.limits?.resetCredits, null);
  assert.equal(account?.limits?.extraUsage, null);
  assert.equal(body.includes(HOST_OAUTH), false);
  assert.equal(body.includes("nico@"), false);
  const seen = recordedDb.called("ConnectShare", "updateAndCount")[0]?.data as { peerName: string; peerVersion: string };
  assert.deepEqual([seen.peerName, seen.peerVersion], ["hub.robin.test", "0.1.0"]);
});

function claimRequest(invite: string, headers: Record<string, string> = {}): Request {
  return new Request(`${HOST}/api/connect/v1/claim`, {
    method: "POST",
    headers: { authorization: `Bearer ${invite}`, "x-llmhub-connect-hub": "hub.robin.test", "x-llmhub-connect-version": "0.1.0", ...headers },
  });
}

function shareUpdates(): { where: unknown[]; data: Record<string, unknown> }[] {
  return recordedDb.called("ConnectShare", "updateAndCount").map((call) => ({ where: call.where, data: call.data as Record<string, unknown> }));
}

function updatesOnly(where: unknown[] | undefined, row: Record<string, unknown>, others: Record<string, unknown>[]): boolean {
  return Boolean(where) && matchesWhere(row, where!) && others.every((other) => !matchesWhere({ ...row, ...other }, where!));
}

test("an unused invite is exchanged for a secret of its own, which works where the invite does not", async () => {
  share = shareRow({ confirmedAt: null });
  const { POST } = await import("@/app/api/connect/v1/claim/route");
  const res = await POST(claimRequest(INVITE));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const claimed = (await res.json()) as { protocol: number; secret: string };
  assert.equal(claimed.protocol, 1);
  assert.match(claimed.secret, /^lhc_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(claimed.secret, INVITE);
  const [exchange] = shareUpdates();
  assert.ok(
    updatesOnly(exchange?.where, { id: "share-1", tokenHash: digest(INVITE), confirmedAt: null }, [
      { id: "share-2" },
      { tokenHash: digest("other") },
      { confirmedAt: new Date() },
    ]),
  );
  assert.equal(exchange?.data.secretHash, digest(claimed.secret));
  assert.deepEqual([exchange?.data.peerName, exchange?.data.peerVersion], ["hub.robin.test", "0.1.0"]);
  const audit = recordedDb.called("GatewayAuditLog", "create")[0]?.data as { action: string } | undefined;
  assert.equal(audit?.action, "connect_share.claim");

  const { GET } = await import("@/app/api/connect/v1/state/route");
  assert.equal((await GET(connectRequest("/api/connect/v1/state", null, { authorization: `Bearer ${INVITE}` }))).status, 401);
});

test("the first request with the secret confirms the claim, and later claims of the invite are turned away", async () => {
  share = shareRow({ confirmedAt: null });
  const { GET } = await import("@/app/api/connect/v1/state/route");
  assert.equal((await GET(connectRequest("/api/connect/v1/state", null))).status, 200);
  const confirm = shareUpdates().find((update) => "confirmedAt" in update.data);
  assert.ok(
    updatesOnly(confirm?.where, { id: "share-1", secretHash: digest(TOKEN), confirmedAt: null }, [
      { id: "share-2" },
      { secretHash: digest("other") },
      { confirmedAt: new Date() },
    ]),
  );
  assert.ok(confirm?.data.confirmedAt instanceof Date);

  recordedDb.calls.length = 0;
  share = shareRow();
  const { POST } = await import("@/app/api/connect/v1/claim/route");
  const refused = await POST(claimRequest(INVITE, { "x-llmhub-connect-hub": "hub.mallory.test" }));
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "invite_already_used");
  const [note] = shareUpdates();
  assert.equal(note?.data.refusedPeer, "hub.mallory.test");
  assert.equal(
    shareUpdates().some((update) => "secretHash" in update.data),
    false,
  );
  const audit = recordedDb.called("GatewayAuditLog", "create")[0]?.data as { action: string } | undefined;
  assert.equal(audit?.action, "connect_share.claim_refused");
});

test("a claim needs a known invite", async () => {
  const { POST } = await import("@/app/api/connect/v1/claim/route");
  assert.equal((await POST(claimRequest(`lhc_${"x".repeat(43)}`))).status, 401);
  assert.equal((await POST(claimRequest(API_KEY))).status, 401);
  assert.equal(shareUpdates().length, 0);
});

test("the state needs a connect token", async () => {
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const res = await GET(connectRequest("/api/connect/v1/state", null, { authorization: `Bearer ${API_KEY}` }));
  assert.equal(res.status, 401);
});

test("a model the shared account does not serve is not found, and the API pool stays out of reach", async () => {
  const { POST } = await import("@/app/api/connect/v1/chat/completions/route");
  for (const model of ["gpt-unknown", `api/${HOST_ALIAS}`, HOST_ALIAS]) {
    const res = await POST(connectRequest("/api/connect/v1/chat/completions", { model, messages: [{ role: "user", content: "hi" }] }));
    assert.equal(res.status, 404, model);
  }
  assert.deepEqual(calls, []);
});

test("a connected hub never spills to the API key of the sharing hub", async () => {
  const api = provider("api-anthropic", { kind: "anthropic", baseUrl: "https://api.anthropic.test", apiKey: seal("sk-ant-api"), login: null });
  gateway.groups.set(HOST_ALIAS, hostGroup([route("host-api-route", api, "anthropic")]));
  routing = [{ kind: "claude", strategy: "smart", apiFallback: true, keyConcurrency: 0 }];
  const { forgetAccountPolicies } = await import("@/lib/gateway/routing/account-routing");
  forgetAccountPolicies();
  anthropic = limited;
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(
    connectRequest(
      "/api/connect/v1/messages",
      { ...messages(UPSTREAM_MODEL), fallbacks: [`api/${HOST_ALIAS}`] },
      { "anthropic-version": "2023-06-01" },
    ),
  );
  assert.equal(res.status, 429);
  assert.deepEqual(
    calls.map((call) => call.url),
    [ANTHROPIC],
  );
  assert.equal(calls[0]?.headers.authorization, `Bearer ${HOST_OAUTH}`);
});

test("the reserve refuses a connected hub before the vendor is called", async () => {
  share = shareRow({ usageCeiling: 60 });
  const reset = new Date(Date.now() + 2 * 3_600_000);
  snapshots = [
    {
      providerId: HOST_ACCOUNT,
      fetchedAt: new Date(),
      limits: {
        plan: "max",
        windows: [{ scope: "", usedPercent: 61, windowSeconds: 18_000, resetsAt: reset.toISOString(), limitReached: false }],
        credits: null,
        resetCredits: null,
        extraUsage: null,
        fetchedAt: new Date().toISOString(),
      },
    },
  ];
  const { restartLimits } = await import("@/lib/gateway/upstreams/limit-store");
  await restartLimits(HOST_ACCOUNT);
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("anthropic-ratelimit-unified-reset"), String(Math.ceil(reset.getTime() / 1000)));
  assert.deepEqual(calls, []);
});

function sessionSnapshot(usedPercent: number, reset: Date) {
  return {
    providerId: HOST_ACCOUNT,
    fetchedAt: new Date(),
    limits: {
      plan: "max",
      windows: [{ scope: "", usedPercent, windowSeconds: 18_000, resetsAt: reset.toISOString(), limitReached: false }],
      credits: null,
      resetCredits: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    },
  };
}

test("the owner's account ceiling also caps a share that allows more", async () => {
  hostCeiling = 50;
  gateway.groups.set(HOST_ALIAS, hostGroup());
  share = shareRow({ usageCeiling: 80 });
  const reset = new Date(Date.now() + 2 * 3_600_000);
  snapshots = [sessionSnapshot(55, reset)];
  const { restartLimits } = await import("@/lib/gateway/upstreams/limit-store");
  await restartLimits(HOST_ACCOUNT);
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("anthropic-ratelimit-unified-reset"), String(Math.ceil(reset.getTime() / 1000)));
  assert.deepEqual(calls, []);
});

test("the state scales shared limits to the lower of the share and the account ceiling", async () => {
  hostCeiling = 50;
  share = shareRow({ usageCeiling: 80 });
  snapshots = [sessionSnapshot(40, new Date(Date.now() + 3_600_000))];
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const state = (await (await GET(connectRequest("/api/connect/v1/state", null))).json()) as StateAnswer;
  assert.deepEqual(state.share.usageCeiling, 80);
  assert.deepEqual(
    state.accounts[0]?.limits?.windows.map((window) => [window.usedPercent, window.limitReached]),
    [[80, false]],
  );
});

test("a streamed Messages answer passes through both hubs event by event and is metered on each", async () => {
  anthropic = () => streamReply();
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(
    guestRequest("/api/subscription/v1/messages", { ...messages(GUEST_ALIAS), stream: true }, { "anthropic-version": "2023-06-01" }),
  );
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(
    [...text.matchAll(/^event: (\w+)$/gm)].map((match) => match[1]),
    STREAM_EVENTS.map(([event]) => event),
  );
  assert.equal(text.includes('"text":"hello"'), true);
  assert.equal(text.includes(`"model":"${GUEST_ALIAS}"`), true);
  assert.equal(calls[0]?.body?.stream, true);
  await waitForLogs(2);
  assert.deepEqual(
    logged()
      .map((row) => [row.keyId, row.status, row.promptTokens, row.completionTokens])
      .sort(),
    [
      [gateway.key.id, 200, 11, 7],
      [SHARE_KEY, 200, 11, 7],
    ].sort(),
  );
});

test("a streamed chat answer is translated once, by the hub that owns the account", async () => {
  anthropic = () => streamReply();
  const { POST } = await import("@/app/api/subscription/v1/chat/completions/route");
  const res = await POST(
    guestRequest("/api/subscription/v1/chat/completions", {
      model: GUEST_ALIAS,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi" }],
    }),
  );
  assert.equal(res.status, 200);
  const chunks = (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6));
  assert.equal(chunks.at(-1), "[DONE]");
  const parsed = chunks
    .slice(0, -1)
    .map((chunk) => JSON.parse(chunk) as { model: string; choices: { delta?: { content?: string } }[]; usage?: { prompt_tokens: number } });
  assert.equal(parsed.map((chunk) => chunk.choices[0]?.delta?.content ?? "").join(""), "hello");
  assert.equal(
    parsed.every((chunk) => chunk.model === GUEST_ALIAS),
    true,
  );
  assert.equal(parsed.find((chunk) => chunk.usage)?.usage?.prompt_tokens, 11);
  await waitForLogs(2);
  assert.deepEqual(
    logged()
      .map((row) => [row.keyId, row.status])
      .sort(),
    [
      [gateway.key.id, 200],
      [SHARE_KEY, 200],
    ].sort(),
  );
});

test("a stream that breaks at the vendor ends as an error on both hubs, not as a short answer", async () => {
  anthropic = () => streamReply(STREAM_EVENTS.slice(0, 3));
  const { POST } = await import("@/app/api/subscription/v1/chat/completions/route");
  const res = await POST(
    guestRequest("/api/subscription/v1/chat/completions", { model: GUEST_ALIAS, stream: true, messages: [{ role: "user", content: "hi" }] }),
  );
  const text = await res.text();
  assert.equal(text.includes('"error"'), true);
  assert.equal(text.trimEnd().endsWith("data: [DONE]"), true);
  await waitForLogs(2);
  assert.deepEqual(
    logged()
      .map((row) => [row.keyId, row.status])
      .sort(),
    [
      [gateway.key.id, 502],
      [SHARE_KEY, 502],
    ].sort(),
  );
});

test("a share key that belongs to a person is refused, so a share never depends on one console account", async () => {
  shareKeyOwner = "user-1";
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 401);
  assert.deepEqual(calls, []);
});

test("the sharing hub serves exactly the model that was asked for, also when one group holds several of the account", async () => {
  const account = provider(HOST_ACCOUNT);
  const opus = { ...route("host-opus-route", account), model: "claude-opus-5-5", weight: 50 };
  gateway.groups.set(HOST_ALIAS, groupRow(HOST_ALIAS, { vendor: "anthropic", deployments: [opus, route("host-route", account)] }));
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 200);
  assert.deepEqual(
    calls.map((call) => [call.url, call.body?.model]),
    [[ANTHROPIC, UPSTREAM_MODEL]],
  );
});

test("a model in several groups is served by a group without a premium tier first", async () => {
  const premium = "a-fast-sonnet";
  gateway.groups.set(
    premium,
    groupRow(premium, { vendor: "anthropic", strategy: "fast", deployments: [route("fast-route", provider(HOST_ACCOUNT))] }),
  );
  hostAliases = [
    { groupAlias: premium, group: { strategy: "fast" } },
    { groupAlias: HOST_ALIAS, group: { strategy: "least_inflight" } },
  ];
  const { POST } = await import("@/app/api/connect/v1/chat/completions/route");
  const res = await POST(
    connectRequest("/api/connect/v1/chat/completions", { model: UPSTREAM_MODEL, messages: [{ role: "user", content: "hi" }] }),
  );
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { model: string }).model, HOST_ALIAS);
  gateway.groups.delete(premium);
});

test("an oversized model name is refused without a lookup", async () => {
  const { POST } = await import("@/app/api/connect/v1/chat/completions/route");
  const res = await POST(
    connectRequest("/api/connect/v1/chat/completions", { model: "m".repeat(5_000), messages: [{ role: "user", content: "hi" }] }),
  );
  assert.equal(res.status, 404);
  assert.deepEqual(recordedDb.called("Deployment"), []);
});

test("when the sharing hub is unreachable the request moves to an own account and the shared one rests", async () => {
  const own = route("own-route", provider(OTHER_ACCOUNT));
  gateway.groups.set(
    GUEST_ALIAS,
    groupRow(GUEST_ALIAS, { vendor: "anthropic", deployments: [{ ...route("guest-route", mirrored()), weight: 50 }, own] }),
  );
  hostDown = true;
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const first = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(first.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${HOST}/api/connect/v1/messages`, ANTHROPIC],
  );
  calls.length = 0;
  const second = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(second.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [ANTHROPIC],
  );
});

test("routing reads shared accounts from a short cache, and only for accounts without a sign-in of their own", async () => {
  const { POST: chat } = await import("@/app/api/v1/chat/completions/route");
  const plain = await chat(guestRequest("/api/v1/chat/completions", { model: "gpt-test", messages: [{ role: "user", content: "hi" }] }));
  assert.equal(plain.status, 200);
  const { POST: host } = await import("@/app/api/connect/v1/messages/route");
  assert.equal((await host(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)))).status, 200);
  assert.deepEqual(recordedDb.called("ConnectAccount", "all"), []);

  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  for (let turn = 0; turn < 3; turn++) {
    const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
    assert.equal(res.status, 200);
  }
  assert.equal(recordedDb.called("ConnectAccount", "all").length, 1);

  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");
  forgetConnectAccounts();
  await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(recordedDb.called("ConnectAccount", "all").length, 2);
});

test("a change that lands while the shared index loads is not hidden by that load", async () => {
  const loads: ((rows: unknown[]) => void)[] = [];
  recordedDb.handlers.ConnectAccount = {
    all: () => new Promise((resolve) => loads.push(resolve)),
  };
  const mirrored = (status: string) => [{ providerId: GUEST_ACCOUNT, linkId: "link-1", remoteId: HOST_ACCOUNT, status }];
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const send = () => POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");

  const before = send();
  await started(loads, 1);
  forgetConnectAccounts();
  const after = send();
  await started(loads, 2);
  loads[1]?.(mirrored("paused"));
  loads[0]?.(mirrored("active"));

  assert.equal((await before).status, 200);
  assert.equal((await after).status, 503);
  assert.equal((await send()).status, 503);
  assert.equal(loads.length, 2);
});

test("an account its hub withholds says so instead of asking for a sign-in", async () => {
  mirroredStatus = "paused";
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 503);
  const body = (await res.json()) as { error: { message: string } };
  assert.equal(body.error.message, "the hub that shares this account has paused it or no longer shares it");
  assert.deepEqual(calls, []);
});

test("an account missing from the shared index is never sent to its vendor", async () => {
  recordedDb.handlers.ConnectAccount = { all: () => [] };
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 503);
  assert.deepEqual(calls, []);
});

test("the state says whether this hub stores prompts or inspects PII and notes both peer requirements", async () => {
  gateway.enterprise = { pii: { enabled: false, mode: "redact", entities: [] } };
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const read = async (headers: Record<string, string> = {}) =>
    ((await (await GET(connectRequest("/api/connect/v1/state", null, headers))).json()) as StateAnswer).logging;
  assert.deepEqual(await read(), { content: false, pii: false });
  shareKeyLogs = true;
  gateway.enterprise = { pii: { enabled: true, mode: "redact", entities: [] } };
  assert.deepEqual(await read({ "x-llmhub-connect-no-logging": "1", "x-llmhub-connect-no-pii": "1" }), {
    content: true,
    pii: true,
  });
  gateway.enterprise = { log_content: false, pii: { enabled: false, mode: "redact", entities: [] } };
  assert.deepEqual(await read({ "x-llmhub-connect-no-pii": "1" }), { content: false, pii: false });
  assert.deepEqual(
    shareUpdates().map((update) => [update.data.peerNoLogging, update.data.peerNoPii]),
    [
      [false, false],
      [true, true],
      [false, true],
    ],
  );
});

test("a hub that asks for no logging or no PII is refused before the vendor only for the active flag", async () => {
  gateway.enterprise = { pii: { enabled: false, mode: "redact", entities: [] } };
  shareKeyLogs = true;
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const refused = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "x-llmhub-connect-no-logging": "1" }));
  assert.equal(refused.status, 403);
  const body = (await refused.json()) as { error: { type: string; message: string } };
  assert.equal(body.error.type, "permission_error");
  assert.match(body.error.message, /stores the prompts and answers of this share/);
  assert.deepEqual(calls, []);
  assert.deepEqual(recordedDb.called("RequestLogContent", "create"), []);

  assert.equal(
    (await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "x-llmhub-connect-no-pii": "1" }))).status,
    200,
  );
  shareKeyLogs = false;
  gateway.enterprise = { pii: { enabled: true, mode: "redact", entities: [] } };
  calls.length = 0;
  const piiRefused = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "x-llmhub-connect-no-pii": "1" }));
  assert.equal(piiRefused.status, 403);
  const piiBody = (await piiRefused.json()) as { error: { type: string; message: string } };
  assert.equal(piiBody.error.type, "permission_error");
  assert.match(piiBody.error.message, /runs PII inspection on this share/);
  assert.deepEqual(calls, []);

  assert.equal(
    (await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "x-llmhub-connect-no-logging": "1" }))).status,
    200,
  );
  gateway.enterprise = { pii: { enabled: false, mode: "redact", entities: [] } };
  const quiet = await POST(
    connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), {
      "x-llmhub-connect-no-logging": "1",
      "x-llmhub-connect-no-pii": "1",
    }),
  );
  assert.equal(quiet.status, 200);
});

test("a link with separate logging and PII flags sends each header and holds back independently", async () => {
  gateway.enterprise = { pii: { enabled: false, mode: "redact", entities: [] } };
  linkLogging = { requireNoLogging: true, hostLogsContent: false, requireNoPii: true, hostInspectsPii: false };
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const send = () => POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal((await send()).status, 200);
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-logging"], "1");
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-pii"], "1");

  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");
  for (const hostLogsContent of [true, null]) {
    calls.length = 0;
    linkLogging = { requireNoLogging: true, hostLogsContent, requireNoPii: false, hostInspectsPii: true };
    forgetConnectAccounts();
    const res = await send();
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { message: string } };
    assert.match(body.error.message, /stores prompts and answers/);
    assert.deepEqual(calls, []);
  }

  for (const hostInspectsPii of [true, null]) {
    calls.length = 0;
    linkLogging = { requireNoLogging: false, hostLogsContent: true, requireNoPii: true, hostInspectsPii };
    forgetConnectAccounts();
    const res = await send();
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { message: string } };
    assert.match(body.error.message, /runs PII inspection/);
    assert.deepEqual(calls, []);
  }

  linkLogging = { requireNoLogging: false, hostLogsContent: true, requireNoPii: true, hostInspectsPii: false };
  forgetConnectAccounts();
  calls.length = 0;
  assert.equal((await send()).status, 200);
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-logging"], undefined);
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-pii"], "1");

  linkLogging = { requireNoLogging: false, hostLogsContent: true, requireNoPii: false, hostInspectsPii: true };
  forgetConnectAccounts();
  calls.length = 0;
  assert.equal((await send()).status, 200);
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-logging"], undefined);
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-pii"], undefined);
});

test("a caller cannot drop the no-logging or no-PII headers of its hub", async () => {
  gateway.enterprise = { pii: { enabled: false, mode: "redact", entities: [] } };
  linkLogging = { requireNoLogging: true, hostLogsContent: false, requireNoPii: true, hostInspectsPii: false };
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(
    guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), {
      "anthropic-version": "2023-06-01",
      "x-llmhub-connect-no-logging": "0",
      "x-llmhub-connect-no-pii": "0",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-logging"], "1");
  assert.equal(calls[0]?.headers["x-llmhub-connect-no-pii"], "1");
});

test("when the sharing hub enables logging or PII before the next sync, it refuses at once and the vendor is never called", async () => {
  gateway.enterprise = { pii: { enabled: false, mode: "redact", entities: [] } };
  linkLogging = { requireNoLogging: true, hostLogsContent: false, requireNoPii: false, hostInspectsPii: false };
  shareKeyLogs = true;
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.notEqual(res.status, 200);
  assert.equal(
    calls.some((call) => call.url === ANTHROPIC),
    false,
  );
  assert.ok(calls.some((call) => call.url === `${HOST}/api/connect/v1/messages`));

  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");
  const { clearCooldowns } = await import("@/lib/gateway/routing/provider-health");
  await clearCooldowns(["guest-route"]);
  calls.length = 0;
  shareKeyLogs = false;
  gateway.enterprise = { pii: { enabled: true, mode: "redact", entities: [] } };
  linkLogging = { requireNoLogging: false, hostLogsContent: false, requireNoPii: true, hostInspectsPii: false };
  forgetConnectAccounts();
  const piiRes = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.notEqual(piiRes.status, 200);
  assert.equal(
    calls.some((call) => call.url === ANTHROPIC),
    false,
  );
  assert.ok(calls.some((call) => call.url === `${HOST}/api/connect/v1/messages`));
});

function hostApi(id = HOST_API, credential = SHARED_API_KEY) {
  return provider(id, { kind: "anthropic", baseUrl: "https://api.anthropic.test", apiKey: seal(credential), login: null });
}

function apiShare(change: Record<string, unknown> = {}) {
  return shareRow({
    allowApi: true,
    accounts: [
      { providerId: HOST_ACCOUNT, provider: { kind: "claude", internal: false } },
      { providerId: HOST_API, provider: { kind: "anthropic", internal: false } },
    ],
    ...change,
  });
}

function withHostApi(): void {
  gateway.groups.set(
    HOST_ALIAS,
    hostGroup([
      { ...route("host-private-api-route", hostApi("acct-private-api", "private-provider-credential"), "anthropic"), weight: 50 },
      route("host-shared-api-route", hostApi(), "anthropic"),
    ]),
  );
}

function mirroredApi() {
  return provider(GUEST_API, { kind: "anthropic", baseUrl: `${HOST}/api/connect/v1`, apiKey: "", login: null });
}

function apiAccountRequest(path: string, body: JsonMap, headers: Record<string, string> = {}): Request {
  return connectRequest(path, body, { "x-llmhub-connect-account": HOST_API, "anthropic-version": "2023-06-01", ...headers });
}

test("a shared API provider serves the connected hub on its own key and is billed on the share key", async () => {
  share = apiShare();
  withHostApi();
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(apiAccountRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { content: { text: string }[] }).content[0]?.text, "hello from the shared account");
  assert.deepEqual(
    calls.map((call) => [call.url, call.headers["x-api-key"], call.body?.model]),
    [[ANTHROPIC_API, SHARED_API_KEY, UPSTREAM_MODEL]],
  );
  await waitForLogs(1);
  assert.deepEqual(
    logged().map((row) => [row.keyId, row.providerId, row.status]),
    [[SHARE_KEY, HOST_API, 200]],
  );
});

test("a shared API provider is pinned: a failure there never moves to another API provider or a sign-in", async () => {
  share = apiShare();
  withHostApi();
  anthropic = limited;
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(apiAccountRequest("/api/connect/v1/messages", { ...messages(UPSTREAM_MODEL), fallbacks: [HOST_ALIAS] }));
  assert.equal(res.status, 429);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]?.url, calls[0]?.headers["x-api-key"]], [ANTHROPIC_API, SHARED_API_KEY]);
});

test("without API sharing the same provider is not shared, even when the share still lists it", async () => {
  share = apiShare({ allowApi: false });
  withHostApi();
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(apiAccountRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { error: { message: string } }).error.message, "this account is not shared with the calling hub");
  assert.deepEqual(calls, []);

  const { GET } = await import("@/app/api/connect/v1/state/route");
  const state = (await (await GET(connectRequest("/api/connect/v1/state", null))).json()) as StateAnswer;
  assert.deepEqual(
    state.accounts.map((account) => account.id),
    [HOST_ACCOUNT],
  );
});

test("a shared API provider is refused while the share has no budget", async () => {
  share = apiShare();
  shareKeyBudget = "0";
  withHostApi();
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(apiAccountRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 403);
  assert.equal(
    ((await res.json()) as { error: { message: string } }).error.message,
    "this hub shares API providers only while the share has a budget",
  );
  assert.deepEqual(calls, []);
});

test("an internal API provider is never shared, even with API sharing on", async () => {
  share = apiShare({
    accounts: [
      { providerId: HOST_ACCOUNT, provider: { kind: "claude", internal: false } },
      { providerId: HOST_API, provider: { kind: "anthropic", internal: true } },
    ],
  });
  withHostApi();
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(apiAccountRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 403);
  assert.deepEqual(calls, []);
});

test("the reserve applies to subscription accounts only, not to a shared API provider", async () => {
  share = apiShare({ usageCeiling: 60 });
  withHostApi();
  const reset = new Date(Date.now() + 2 * 3_600_000).toISOString();
  snapshots = [HOST_ACCOUNT, HOST_API].map((providerId) => ({
    providerId,
    fetchedAt: new Date(),
    limits: {
      plan: "max",
      windows: [{ scope: "", usedPercent: 61, windowSeconds: 18_000, resetsAt: reset, limitReached: false }],
      credits: null,
      resetCredits: null,
      extraUsage: null,
      fetchedAt: new Date().toISOString(),
    },
  }));
  const { restartLimits } = await import("@/lib/gateway/upstreams/limit-store");
  await restartLimits(HOST_ACCOUNT);
  await restartLimits(HOST_API);
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const subscription = await POST(connectRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL), { "anthropic-version": "2023-06-01" }));
  assert.equal(subscription.status, 429);
  assert.equal(calls.length, 0);
  const api = await POST(apiAccountRequest("/api/connect/v1/messages", messages(UPSTREAM_MODEL)));
  assert.equal(api.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [ANTHROPIC_API],
  );
});

test("with API sharing on, a subscription account still never spills to an API provider", async () => {
  share = apiShare();
  withHostApi();
  routing = [{ kind: "claude", strategy: "smart", apiFallback: true, keyConcurrency: 0 }];
  const { forgetAccountPolicies } = await import("@/lib/gateway/routing/account-routing");
  forgetAccountPolicies();
  anthropic = limited;
  const { POST } = await import("@/app/api/connect/v1/messages/route");
  const res = await POST(
    connectRequest(
      "/api/connect/v1/messages",
      { ...messages(UPSTREAM_MODEL), fallbacks: [`api/${HOST_ALIAS}`] },
      { "anthropic-version": "2023-06-01" },
    ),
  );
  assert.equal(res.status, 429);
  assert.deepEqual(
    calls.map((call) => call.url),
    [ANTHROPIC],
  );
  assert.equal(calls[0]?.headers.authorization, `Bearer ${HOST_OAUTH}`);
});

test("token counting on a shared API provider routes on the API pool", async () => {
  share = apiShare();
  withHostApi();
  anthropic = () => Response.json({ input_tokens: 42 });
  const { POST } = await import("@/app/api/connect/v1/messages/count_tokens/route");
  const res = await POST(apiAccountRequest("/api/connect/v1/messages/count_tokens", messages(UPSTREAM_MODEL)));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { input_tokens: 42 });
  assert.deepEqual(
    calls.map((call) => [call.url, call.headers["x-api-key"]]),
    [[`${ANTHROPIC_API}/count_tokens`, SHARED_API_KEY]],
  );
});

test("the state lists a shared API provider by name, without limits, only while API sharing is on", async () => {
  share = apiShare();
  const apiRow = {
    id: HOST_API,
    name: "Team Anthropic",
    kind: "anthropic",
    enabled: true,
    internal: false,
    discovered: hostProvider().discovered,
    login: null,
    limitSnapshot: null,
  };
  const served = [
    { providerId: HOST_ACCOUNT, model: UPSTREAM_MODEL, groupAlias: HOST_ALIAS },
    { providerId: HOST_API, model: UPSTREAM_MODEL, groupAlias: HOST_ALIAS },
  ];
  recordedDb.handlers.ProviderConnection = {
    all: (call) => [{ ...hostProvider(), internal: false }, apiRow].filter((row) => matchesWhere(row, call.where)),
  };
  recordedDb.handlers.Deployment = { all: (call) => ("providerId" in shorthand(call) ? [] : served) };
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const state = (await (await GET(connectRequest("/api/connect/v1/state", null))).json()) as StateAnswer;
  const api = state.accounts.find((account) => account.id === HOST_API);
  assert.deepEqual(
    api && {
      kind: api.kind,
      account: api.account,
      plan: api.plan,
      status: api.status,
      limits: api.limits,
      models: api.models.map((model) => model.id),
    },
    { kind: "anthropic", account: "Team Anthropic", plan: "", status: "active", limits: null, models: [UPSTREAM_MODEL] },
  );
  assert.equal(JSON.stringify(state).includes(SHARED_API_KEY), false);

  const { forgetConnectShares } = await import("@/lib/gateway/access/connect-gate");
  forgetConnectShares();
  share = apiShare({ allowApi: false });
  const hidden = (await (await GET(connectRequest("/api/connect/v1/state", null))).json()) as StateAnswer;
  assert.deepEqual(
    hidden.accounts.map((account) => account.id),
    [HOST_ACCOUNT],
  );
});

test("Connect preserves System One discovery for routed decision models even with a specialty name", async () => {
  const kind = "openai_compat";
  share = apiShare({ accounts: [{ providerId: HOST_API, provider: { kind, internal: false } }] });
  const systemOne = { releaseDate: "2026-10-01", text: false };
  const discovered = [{ id: "moderation-v1", systemOne }, { id: "embedding-v1" }, { id: "unrouted", systemOne }];
  recordedDb.handlers.ProviderConnection = {
    all: () => [{ id: HOST_API, kind, name: "Decisions", enabled: true, internal: false, discovered }],
  };
  recordedDb.handlers.Deployment = {
    all: () => ["moderation-v1", "embedding-v1"].map((model) => ({ providerId: HOST_API, model, groupAlias: HOST_ALIAS })),
  };
  const { GET } = await import("@/app/api/connect/v1/state/route");
  const state = connectStateSchema.parse(await (await GET(connectRequest("/api/connect/v1/state", null))).json());
  assert.deepEqual(
    state.accounts[0].models.map(({ id, systemOne }) => ({ id, systemOne })),
    [discovered[0]],
  );
});

test("System One crosses both hubs on the shared API provider and exact upstream model, metered once on each hub", async () => {
  const kind = "openai_compat";
  const model = "decisions-v2";
  share = apiShare({ accounts: [{ providerId: HOST_API, provider: { kind, internal: false } }] });
  const guest = provider(GUEST_API, { kind, baseUrl: `${HOST}/api/connect/v1`, login: null });
  const host = provider(HOST_API, { kind, baseUrl: UPSTREAM, apiKey: seal(SHARED_API_KEY), login: null });
  const shared = { ...route("decision-host", host, kind), model };
  gateway.groups.set("triage", groupRow("triage", { deployments: [{ ...route("decision-guest", guest, kind), model }] }));
  gateway.groups.set(
    HOST_ALIAS,
    groupRow(HOST_ALIAS, {
      deployments: [
        { ...shared, id: "different-model", model: "decisions-v1", weight: 50 },
        { ...shared, id: "private-provider", providerId: OTHER_ACCOUNT, provider: { ...host, id: OTHER_ACCOUNT }, weight: 50 },
        shared,
      ],
    }),
  );
  recordedDb.handlers.Deployment = {
    all: (call) => {
      const where = shorthand(call);
      return where.providerId === HOST_API && where.model === model ? hostAliases : [];
    },
  };
  gateway.key = virtualKeyRow({ models: ["triage"], allowedEndpoints: ["systemone"] });
  const questions = { severity: { type: "choice", instructions: "How urgent?", criteria: { low: "Notice", high: "Outage" } } };
  const body = { model: "triage", state: "Service unavailable", questions };
  const reply = { model, answers: { severity: { type: "choice", choice: "high" } }, usage: { input_tokens: 14, output_tokens: 1 } };
  gateway.reply = () => Response.json(reply);
  const { POST } = await import("@/app/api/v1/systemone/route");
  const res = await POST(
    guestRequest("/api/v1/systemone", body, {
      "typesafe-danger-zone-long-context": "true",
      "x-llmhub-connect-account": OTHER_ACCOUNT,
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), reply);
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${HOST}/api/connect/v1/systemone`, `${UPSTREAM}/systemone`],
  );
  const [toHost, toVendor] = calls;
  assert.equal(toHost.redirect, "error");
  assert.equal(toHost.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(toHost.headers["x-llmhub-connect-account"], HOST_API);
  assert.equal(toVendor.headers.authorization, `Bearer ${SHARED_API_KEY}`);
  assert.equal(toVendor.headers["x-llmhub-connect-account"], undefined);
  assert.equal(toVendor.headers["typesafe-danger-zone-long-context"], "true");
  assert.deepEqual(toHost.body, { ...body, model });
  assert.deepEqual(toVendor.body, { ...body, model });
  assert.deepEqual(
    logged().map((row) => [row.keyId, row.providerId, row.promptTokens, row.completionTokens]),
    [
      [SHARE_KEY, HOST_API, 14, 1],
      [gateway.key.id, GUEST_API, 14, 1],
    ],
  );
});

test("Connect System One refuses API keys, subscription accounts and unshared models before dispatch", async () => {
  share = apiShare();
  const { POST } = await import("@/app/api/connect/v1/systemone/route");
  const path = "/api/connect/v1/systemone";
  const body = { model: "unshared", state: "ping", questions: { ok: { type: "noul" } } };
  assert.equal((await POST(connectRequest(path, body, { authorization: `Bearer ${API_KEY}` }))).status, 401);
  const subscription = await POST(connectRequest(path, body));
  assert.equal(subscription.status, 400);
  assert.equal((await subscription.json()).error.code, "unsupported_endpoint");
  assert.equal((await POST(connectRequest(path, body, { "x-llmhub-connect-account": HOST_API }))).status, 404);
  assert.equal((await POST(connectRequest(path, body, { "x-llmhub-connect-account": OTHER_ACCOUNT }))).status, 403);
  assert.deepEqual(calls, []);
});

test("a mirrored API provider on the connected hub runs through the sharing hub, which alone holds the key", async () => {
  share = apiShare();
  withHostApi();
  gateway.groups.set(
    GUEST_API_ALIAS,
    groupRow(GUEST_API_ALIAS, { vendor: "anthropic", deployments: [route("guest-api-route", mirroredApi(), "anthropic")] }),
  );
  const { POST } = await import("@/app/api/v1/messages/route");
  const res = await POST(guestRequest("/api/v1/messages", messages(GUEST_API_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 200);
  const json = (await res.json()) as { model: string; content: { text: string }[] };
  assert.equal(json.model, GUEST_API_ALIAS);
  assert.equal(json.content[0]?.text, "hello from the shared account");
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${HOST}/api/connect/v1/messages`, ANTHROPIC_API],
  );
  const [toHost, toVendor] = calls;
  assert.equal(toHost?.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(toHost?.headers["x-llmhub-connect-account"], HOST_API);
  assert.equal(toHost?.headers["x-api-key"], undefined);
  assert.equal(toHost?.redirect, "error");
  assert.equal(toVendor?.headers["x-api-key"], SHARED_API_KEY);
  assert.equal(JSON.stringify(toHost).includes(SHARED_API_KEY), false);
  assert.equal(JSON.stringify(toVendor).includes(TOKEN), false);
  await waitForLogs(2);
  assert.deepEqual(
    logged()
      .map((row) => [row.keyId, row.providerId, row.status])
      .sort(),
    [
      [gateway.key.id, GUEST_API, 200],
      [SHARE_KEY, HOST_API, 200],
    ].sort(),
  );
});

test("a mirrored API provider that its hub withholds or no longer lists is never called", async () => {
  gateway.groups.set(
    GUEST_API_ALIAS,
    groupRow(GUEST_API_ALIAS, { vendor: "anthropic", deployments: [route("guest-api-route", mirroredApi(), "anthropic")] }),
  );
  const { POST } = await import("@/app/api/v1/messages/route");
  const send = () => POST(guestRequest("/api/v1/messages", messages(GUEST_API_ALIAS), { "anthropic-version": "2023-06-01" }));
  mirroredStatus = "paused";
  const paused = await send();
  assert.equal(paused.status, 503);
  assert.equal(
    ((await paused.json()) as { error: { message: string } }).error.message,
    "the hub that shares this account has paused it or no longer shares it",
  );
  assert.deepEqual(calls, []);

  const { forgetConnectAccounts } = await import("@/lib/gateway/routing/connect-accounts");
  forgetConnectAccounts();
  recordedDb.handlers.ConnectAccount = { all: () => [] };
  const missing = await send();
  assert.equal(missing.status, 503);
  assert.deepEqual(calls, []);
});

const SAFEGUARD_RESULTS = { tool_use_verdicts: [{ tool_use_id: "toolu_01", decision: "allow", extra: { nested: true } }] };
const TOOL_USE = { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "ls" } };

test("auto mode verdicts and tool_use ids pass through both hubs in a streamed answer", async () => {
  anthropic = () =>
    streamReply([
      STREAM_EVENTS[0]!,
      ["ping", { type: "ping" }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { ...TOOL_USE, input: {} } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null, safeguard_results: SAFEGUARD_RESULTS },
          usage: { output_tokens: 7 },
        },
      ],
      ["message_stop", { type: "message_stop" }],
    ]);
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(
    guestRequest("/api/subscription/v1/messages", { ...messages(GUEST_ALIAS), stream: true }, { "anthropic-version": "2023-06-01" }),
  );
  assert.equal(res.status, 200);
  const events = (await res.text())
    .split("\n\n")
    .filter((block) => block.trim())
    .map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1] ?? "",
      data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "{}") as JsonMap,
    }));
  assert.deepEqual(
    events.map((item) => item.event),
    ["message_start", "ping", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  assert.equal((events[2]!.data.content_block as JsonMap).id, TOOL_USE.id);
  assert.equal(JSON.stringify((events[5]!.data.delta as JsonMap).safeguard_results), JSON.stringify(SAFEGUARD_RESULTS));
});

test("auto mode verdicts and tool_use ids pass through both hubs in a non-streamed answer", async () => {
  anthropic = () =>
    Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: UPSTREAM_MODEL,
      content: [TOOL_USE],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: { input_tokens: 11, output_tokens: 7 },
      safeguard_results: SAFEGUARD_RESULTS,
    });
  const { POST } = await import("@/app/api/subscription/v1/messages/route");
  const res = await POST(guestRequest("/api/subscription/v1/messages", messages(GUEST_ALIAS), { "anthropic-version": "2023-06-01" }));
  assert.equal(res.status, 200);
  const json = (await res.json()) as JsonMap;
  assert.deepEqual(json.content, [TOOL_USE]);
  assert.equal(JSON.stringify(json.safeguard_results), JSON.stringify(SAFEGUARD_RESULTS));
});
