import { API_KEY, gateway, gatewayRequest, groupRow, resetGateway, UPSTREAM } from "./support/gateway-harness";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { seal } from "@/lib/crypto";
import { gateResponse } from "@/lib/gateway/access/gate";
import { upstreamError } from "@/lib/gateway/dispatch/upstream";
import { AUTO_MODE_CHECK_RETIRED, capabilityRejected, GateError } from "@/lib/gateway/errors";
import { claudeCodeSession } from "@/lib/gateway/protocols/messages";
import type { JsonMap } from "@/types/gateway";
import type { ResolvedDeployment } from "@/types/routing";

const REVIEW_BETA = "dangerous-tool-use-2026-09-03";
const UPSTREAM_REQUEST_ID = "req_011upstream";
const RETIRED_MESSAGE = "Auto mode gateway checks are no longer accepted for this organization.";
const BETA_SENTENCE = `Unexpected value(s) \`${REVIEW_BETA}\` for the \`anthropic-beta\` header. Please consult our documentation at docs.claude.com or try again without the header.`;
const CLASSIFIER_USER_ID = JSON.stringify({ device_id: "d1", session_id: "s-auto", fallback_check: 1, cc_entrypoint: "cli" });
const CLIENT_HEADERS = { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "anthropic-beta": REVIEW_BETA };
const MESSAGE_PATHS = ["/api/v1/messages", "/api/subscription/v1/messages", "/api/connect/v1/messages"];

function anthropicRoute(model: string): JsonMap {
  return {
    id: `route-${model}`,
    kind: "anthropic",
    baseUrl: UPSTREAM,
    model,
    weight: 1,
    costInput: 0,
    costOutput: 0,
    providerId: `provider-${model}`,
    provider: {
      id: `provider-${model}`,
      kind: "anthropic",
      baseUrl: UPSTREAM,
      apiKey: seal("sk-ant-upstream"),
      zdr: false,
      retentionDays: null,
      region: "",
      noTraining: false,
      enabled: true,
      restricted: false,
      assignments: [],
    },
  };
}

function useAnthropic(alias: string): void {
  resetGateway();
  gateway.groups.set(alias, groupRow(alias, { vendor: "anthropic", deployments: [anthropicRoute(`${alias}-model`)] }));
}

function accountGroup(alias: string): JsonMap {
  return groupRow(alias, {
    vendor: "anthropic",
    deployments: ["acct-a", "acct-b"].map((account, index) => ({
      id: `${alias}-${account}`,
      kind: "claude",
      baseUrl: "",
      model: `${alias}-model`,
      weight: 10 - index,
      costInput: 0,
      costOutput: 0,
      providerId: account,
      provider: {
        id: account,
        kind: "claude",
        baseUrl: "",
        apiKey: "",
        zdr: false,
        retentionDays: null,
        region: "",
        noTraining: false,
        enabled: true,
        restricted: false,
        assignments: [],
        login: { status: "active" },
      },
    })),
  });
}

function messagesBody(model: string, extra: JsonMap = {}): JsonMap {
  return {
    model,
    max_tokens: 16,
    metadata: { user_id: CLASSIFIER_USER_ID },
    safeguards: { mode: "auto", rules: [{ kind: "deny", text: "rm -rf" }], unknown_future_key: { nested: true } },
    messages: [{ role: "user", content: "May I run ls?" }],
    ...extra,
  };
}

function anthropicError(status: number, type: string, message: string, extra: JsonMap = {}, headers: Record<string, string> = {}): Response {
  return Response.json(
    { type: "error", error: { type, message, ...extra }, request_id: UPSTREAM_REQUEST_ID },
    { status, headers: { "request-id": UPSTREAM_REQUEST_ID, ...headers } },
  );
}

function retiredReply(): Response {
  return anthropicError(
    400,
    "invalid_request_error",
    RETIRED_MESSAGE,
    { details: { error_code: AUTO_MODE_CHECK_RETIRED } },
    {
      "x-should-retry": "false",
    },
  );
}

async function messagesPost(body: JsonMap): Promise<Response> {
  const { POST } = await import("@/app/api/v1/messages/route");
  return POST(gatewayRequest("/api/v1/messages", body, CLIENT_HEADERS));
}

async function cooling(depId: string): Promise<number | null> {
  const { cooldownEnds } = await import("@/lib/gateway/routing/provider-health");
  return (await cooldownEnds([depId])).get(depId) ?? null;
}

async function routeAccounts(alias: string, fail: (dep: ResolvedDeployment) => GateError) {
  const { withDeployment } = await import("@/lib/gateway/dispatch/chat");
  const served: string[] = [];
  const failure = await withDeployment(
    [alias],
    {},
    async (dep) => {
      served.push(dep.provider_id);
      throw fail(dep);
    },
    { pool: "subscription" },
  ).catch((err: unknown) => err);
  return { served, failure };
}

test("an upstream 400 that retires the auto mode gateway check reaches the client with its status, wording, and error code", async () => {
  useAnthropic("retired");
  gateway.reply = () => retiredReply();
  const res = await messagesPost(messagesBody("retired"));
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.type, "error");
  assert.equal(body.error.type, "invalid_request_error");
  assert.equal(body.error.message, RETIRED_MESSAGE);
  assert.deepEqual(body.error.details, { error_code: AUTO_MODE_CHECK_RETIRED });
  assert.equal(body.request_id, UPSTREAM_REQUEST_ID);
  assert.equal(res.headers.get("request-id"), UPSTREAM_REQUEST_ID);
  assert.match(res.headers.get("x-request-id") ?? "", /^req_[0-9a-f]{24}$/);
  assert.equal(res.headers.get("x-should-retry"), "false");
  assert.equal(gateway.upstream.length, 1);
});

test("a streamed request whose review beta the upstream refuses keeps the API's sentence for the client's fallback", async () => {
  useAnthropic("refused");
  gateway.reply = () => anthropicError(400, "invalid_request_error", BETA_SENTENCE);
  const res = await messagesPost(messagesBody("refused", { stream: true }));
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.message, BETA_SENTENCE);
  assert.equal("details" in body.error, false);
  assert.equal(res.headers.get("request-id"), UPSTREAM_REQUEST_ID);
  assert.equal(gateway.upstream.length, 1);
});

test("a classifier request with fallback_check and safeguards is accepted and keeps its user id", async () => {
  useAnthropic("classifier");
  gateway.reply = () =>
    Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "classifier-model",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    });
  const res = await messagesPost(messagesBody("classifier"));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(gateway.upstream[0]?.body?.metadata, { user_id: CLASSIFIER_USER_ID });
  assert.equal(claudeCodeSession(CLASSIFIER_USER_ID), "s-auto");
});

test("a 502 the hub makes itself carries the hub's request-id, so the client keeps asking for the review", async () => {
  useAnthropic("unreachable");
  gateway.reply = () => {
    throw new TypeError("fetch failed");
  };
  const res = await messagesPost(messagesBody("unreachable"));
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("request-id"), res.headers.get("x-request-id"));
  const body = await res.json();
  assert.equal(body.request_id, res.headers.get("x-request-id"));
  assert.equal(body.error.message, "upstream request failed");
});

test("a provider 500 keeps the provider's request-id, and one without it gets the hub's", async () => {
  const req = () => new Request("http://hub.local/api/v1/messages", { method: "POST" });
  const provider = upstreamError(
    500,
    { type: "error", error: { type: "api_error", message: "Internal server error" } },
    new Headers({ "request-id": UPSTREAM_REQUEST_ID, "x-should-retry": "true" }),
  );
  const own = gateResponse(provider, req());
  assert.equal(own.status, 500);
  assert.equal(own.headers.get("request-id"), UPSTREAM_REQUEST_ID);
  assert.equal(own.headers.get("x-should-retry"), "true");
  const proxy = gateResponse(upstreamError(502, null, new Headers()), req());
  assert.equal(proxy.status, 502);
  assert.equal(proxy.headers.get("request-id"), proxy.headers.get("x-request-id"));
  assert.equal((await proxy.json()).error.message, "upstream returned 502");
});

test("the error code and wording survive every Messages surface and a hop through LLM Hub Connect", async () => {
  const retired = upstreamError(
    400,
    { type: "error", error: { type: "invalid_request_error", message: RETIRED_MESSAGE, details: { error_code: AUTO_MODE_CHECK_RETIRED } } },
    new Headers({ "request-id": UPSTREAM_REQUEST_ID }),
  );
  for (const path of MESSAGE_PATHS) {
    const res = gateResponse(retired, new Request(`http://hub.local${path}`, { method: "POST" }));
    assert.equal(res.status, 400, path);
    const body = await res.json();
    assert.equal(body.error.message, RETIRED_MESSAGE, path);
    assert.deepEqual(body.error.details, { error_code: AUTO_MODE_CHECK_RETIRED }, path);
    assert.equal(res.headers.get("request-id"), UPSTREAM_REQUEST_ID, path);
  }
  const shared = gateResponse(retired, new Request("http://hub.local/api/connect/v1/messages", { method: "POST" }));
  const relayed = upstreamError(shared.status, await shared.json(), shared.headers);
  const client = gateResponse(relayed, new Request("http://hub.local/api/subscription/v1/messages", { method: "POST" }));
  const body = await client.json();
  assert.equal(client.status, 400);
  assert.equal(body.error.message, RETIRED_MESSAGE);
  assert.deepEqual(body.error.details, { error_code: AUTO_MODE_CHECK_RETIRED });
  assert.equal(client.headers.get("request-id"), UPSTREAM_REQUEST_ID);
  const sharingHubFailure = gateResponse(
    new GateError(502, "upstream_error", "upstream request failed"),
    new Request("http://hub.local/api/connect/v1/messages", { method: "POST" }),
  );
  const relayedFailure = upstreamError(sharingHubFailure.status, await sharingHubFailure.json(), sharingHubFailure.headers);
  const connected = gateResponse(relayedFailure, new Request("http://hub.local/api/v1/messages", { method: "POST" }));
  assert.equal(connected.status, 502);
  assert.equal(connected.headers.get("request-id"), sharingHubFailure.headers.get("request-id"));
});

test("provider auth failures keep their wording but drop provider codes and details", () => {
  const forbidden = upstreamError(403, {
    type: "error",
    error: { type: "permission_error", message: "denied", code: "x", details: { error_code: AUTO_MODE_CHECK_RETIRED } },
  });
  assert.equal(forbidden.message, "denied");
  assert.equal(forbidden.code, "upstream_error");
  assert.equal(forbidden.details, null);
  const odd = upstreamError(400, { error: { message: "bad", details: { error_code: "not a code <script>" } } });
  assert.equal(odd.details, null);
});

test("capability rejections are recognized only on request-shape statuses", () => {
  const rejected = (status: number, message: string, details?: { error_code: string }) =>
    capabilityRejected(new GateError(status, "upstream_error", message, { details }));
  assert.equal(rejected(400, BETA_SENTENCE), true);
  assert.equal(rejected(403, `The ${REVIEW_BETA} beta is not available for this organization.`), true);
  assert.equal(rejected(422, "safeguards: Extra inputs are not permitted"), true);
  assert.equal(rejected(400, `capability_rejected: beta_header:${REVIEW_BETA}`), true);
  assert.equal(rejected(400, "nope", { error_code: AUTO_MODE_CHECK_RETIRED }), true);
  assert.equal(rejected(403, "This organization has been disabled."), false);
  assert.equal(rejected(401, BETA_SENTENCE), false);
  assert.equal(rejected(500, BETA_SENTENCE), false);
  assert.equal(rejected(429, BETA_SENTENCE), false);
  assert.equal(capabilityRejected(new Error(BETA_SENTENCE)), false);
});

test("a 403 that refuses the review beta neither cools the account nor moves to another one", async () => {
  resetGateway();
  const alias = "beta-forbidden";
  gateway.groups.set(alias, accountGroup(alias));
  const { served, failure } = await routeAccounts(alias, () =>
    upstreamError(403, {
      type: "error",
      error: { type: "permission_error", message: `The ${REVIEW_BETA} beta is not available for this organization.` },
    }),
  );
  assert.deepEqual(served, ["acct-a"]);
  assert.equal((failure as GateError).status, 403);
  assert.equal(await cooling(`${alias}-acct-a`), null);
  assert.equal(await cooling(`${alias}-acct-b`), null);
});

test("400 and 422 request-shape answers for the review stay with the caller without health marks", async () => {
  const cases: Array<[number, JsonMap]> = [
    [
      400,
      { type: "error", error: { type: "invalid_request_error", message: RETIRED_MESSAGE, details: { error_code: AUTO_MODE_CHECK_RETIRED } } },
    ],
    [400, { type: "error", error: { type: "invalid_request_error", message: BETA_SENTENCE } }],
    [422, { type: "error", error: { type: "invalid_request_error", message: "safeguards: Extra inputs are not permitted" } }],
  ];
  for (const [index, [status, body]] of cases.entries()) {
    resetGateway();
    const alias = `shape-${index}`;
    gateway.groups.set(alias, accountGroup(alias));
    const { served, failure } = await routeAccounts(alias, () => upstreamError(status, body));
    assert.deepEqual(served, ["acct-a"], alias);
    assert.equal((failure as GateError).status, status, alias);
    assert.equal(await cooling(`${alias}-acct-a`), null, alias);
  }
});
