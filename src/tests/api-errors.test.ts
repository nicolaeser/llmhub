import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { shouldAlert } from "@/lib/alerts/notify";
import { AuthError } from "@/lib/auth/errors";
import { ERR_ALL_PAUSED, ERR_NO_HEALTHY, ERR_NOT_ASSIGNED, ERR_UNKNOWN_GROUP, limitMessage, waitingError, waitText } from "@/lib/gateway/core";
import {
  anthropicErrorBody,
  connectionFailureReason,
  GateError,
  gatewayErrorType,
  isConnectionFailure,
  openAIErrorBody,
  usageLimitReset,
} from "@/lib/gateway/errors";
import { gateResponse, restartingError, retryHeaders, toGateError, usageLimitHeaders } from "@/lib/gateway/access/gate";
import { DRAIN_RETRY_SECONDS } from "@/lib/http/drain";
import { upstreamError } from "@/lib/gateway/dispatch/upstream";
import { ApiProblem, PROBLEM_CONTENT_TYPE, problemFromError, problemResponse } from "@/lib/http/problem";
import { isProblemCode, problemSpec } from "@/lib/http/problem-codes";

const root = fileURLToPath(new URL("../..", import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name === "route.ts" ? [full] : [];
  });
}

test("gateway errors carry type, param, and code in the OpenAI shape", () => {
  const err = new GateError(403, "model_access_denied", "model not allowed for this key", { param: "model" });
  assert.deepEqual(openAIErrorBody(err), {
    error: {
      message: "model not allowed for this key",
      type: "permission_error",
      param: "model",
      code: "model_access_denied",
    },
  });
  assert.equal(openAIErrorBody(new GateError(400, "invalid_json", "bad")).error.param, null);
  assert.equal(gatewayErrorType(401, "invalid_api_key"), "authentication_error");
  assert.equal(gatewayErrorType(404, "not_found"), "not_found_error");
  assert.equal(gatewayErrorType(429, "rate_limit_exceeded"), "rate_limit_error");
  assert.equal(gatewayErrorType(429, "budget_exceeded"), "insufficient_quota");
  assert.equal(gatewayErrorType(502, "upstream_error"), "api_error");
  assert.equal(gatewayErrorType(422, "invalid_request"), "invalid_request_error");
});

test("Anthropic error bodies include the request id when present", () => {
  assert.deepEqual(anthropicErrorBody(404, "missing", "req_1"), {
    type: "error",
    error: { type: "not_found_error", message: "missing" },
    request_id: "req_1",
  });
  assert.equal("request_id" in anthropicErrorBody(400, "bad"), false);
});

test("upstream errors keep the provider code and param except for provider auth failures", () => {
  const context = upstreamError(400, {
    error: { message: "too long", param: "messages", code: "context_length_exceeded" },
  });
  assert.equal(context.status, 400);
  assert.equal(context.code, "context_length_exceeded");
  assert.equal(context.param, "messages");
  const auth = upstreamError(401, { error: { message: "bad key", code: "invalid_api_key" } });
  assert.equal(auth.code, "upstream_error");
  assert.equal(upstreamError(0, {}).status, 502);
});

test("unknown failures map to fixed gateway codes without leaking internals", () => {
  assert.equal(toGateError(ERR_UNKNOWN_GROUP).code, "model_not_found");
  assert.equal(toGateError(ERR_UNKNOWN_GROUP).status, 404);
  assert.equal(toGateError(ERR_NO_HEALTHY).code, "no_healthy_deployment");
  assert.equal(toGateError(ERR_ALL_PAUSED).code, "no_healthy_deployment");
  assert.equal(toGateError(ERR_ALL_PAUSED).status, 503);
  assert.equal(toGateError(ERR_NOT_ASSIGNED).code, "account_not_assigned");
  assert.equal(toGateError(ERR_NOT_ASSIGNED).status, 403);
  assert.equal(toGateError(new TypeError("fetch failed")).status, 502);
  assert.equal(toGateError(Object.assign(new Error("slow"), { name: "TimeoutError" })).status, 504);
  assert.equal(toGateError(Object.assign(new Error("big"), { status: 413 })).code, "payload_too_large");
  assert.equal(toGateError(null).code, "internal_error");
  const hidden = toGateError(new Error("password=hunter2 in query"));
  assert.equal(hidden.status, 500);
  assert.equal(hidden.code, "internal_error");
  assert.doesNotMatch(hidden.message, /hunter2/);
});

test("a connection failure names its network cause without the client seeing it", () => {
  const socket = new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  assert.equal(isConnectionFailure(socket), true);
  assert.equal(connectionFailureReason(socket), "other side closed (UND_ERR_SOCKET)");
  const dns = new TypeError("fetch failed", {
    cause: Object.assign(new Error("getaddrinfo EAI_AGAIN api.anthropic.com"), { code: "EAI_AGAIN" }),
  });
  assert.equal(connectionFailureReason(dns), "getaddrinfo EAI_AGAIN api.anthropic.com");
  const refused = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });
  const both = new TypeError("fetch failed", {
    cause: Object.assign(new AggregateError([refused("10.0.0.1:443"), refused("[::1]:443")], ""), { code: "ECONNREFUSED" }),
  });
  assert.equal(connectionFailureReason(both), "connect ECONNREFUSED 10.0.0.1:443; connect ECONNREFUSED [::1]:443");
  assert.equal(connectionFailureReason(new TypeError("fetch failed")), "");
  assert.equal(connectionFailureReason(new Error("fetch failed", { cause: new Error("secret") })), "");
  assert.equal(isConnectionFailure(new TypeError("terminated")), false);
  assert.equal(toGateError(socket).message, "upstream request failed");
});

test("only an upstream 529 reads as overloaded; the gateway's own 503 stays a plain server error", async () => {
  const cooling = toGateError(ERR_NO_HEALTHY);
  const body = await gateResponse(cooling, new Request("http://hub.local/v1/messages", { method: "POST" })).json();
  assert.equal(body.error.type, "api_error");
  assert.doesNotMatch(JSON.stringify(body), /overloaded_error/);
  const overloaded = upstreamError(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
  const upstream = await gateResponse(overloaded, new Request("http://hub.local/v1/messages", { method: "POST" })).json();
  assert.equal(upstream.error.type, "overloaded_error");
});

test("gateResponse picks the OpenAI or Anthropic shape and sets a request id", async () => {
  const err = new GateError(400, "invalid_request", "messages: Required", { param: "messages" });
  const openai = gateResponse(err, new Request("http://hub.local/v1/chat/completions", { method: "POST" }));
  assert.equal(openai.status, 400);
  assert.match(openai.headers.get("x-request-id") ?? "", /^req_[0-9a-f]{24}$/);
  assert.deepEqual(await openai.json(), {
    error: { message: "messages: Required", type: "invalid_request_error", param: "messages", code: "invalid_request" },
  });

  const messages = gateResponse(err, new Request("http://hub.local/v1/messages", { method: "POST" }));
  const body = await messages.json();
  assert.equal(body.type, "error");
  assert.equal(body.error.type, "invalid_request_error");
  assert.equal(body.request_id, messages.headers.get("request-id"));

  const models = gateResponse(
    new GateError(404, "model_not_found", "model not found", { param: "id" }),
    new Request("http://hub.local/v1/models/x", { headers: { "anthropic-version": "2023-06-01" } }),
  );
  assert.equal((await models.json()).error.type, "not_found_error");
});

test("problem responses follow RFC 9457", async () => {
  const req = new Request("http://hub.local/api/teams?x=1", { method: "POST" });
  const res = problemResponse(req, "ALIAS_EXISTS", { detail: "alias already exists" });
  assert.equal(res.status, 409);
  assert.equal(res.headers.get("content-type"), PROBLEM_CONTENT_TYPE);
  const body = await res.json();
  assert.equal(body.status, 409);
  assert.equal(body.code, "ALIAS_EXISTS");
  assert.equal(body.title, "Alias already exists");
  assert.equal(body.detail, "alias already exists");
  assert.equal(body.instance, "/api/teams");
  assert.match(body.type, /\/api-ref#error-ALIAS_EXISTS$/);
  assert.equal(body.request_id, res.headers.get("x-request-id"));
});

test("problemFromError normalizes every error source", async () => {
  const req = new Request("http://hub.local/api/keys");
  const cases: [unknown, number, string][] = [
    [new ApiProblem("INVALID_API_KEY"), 401, "INVALID_API_KEY"],
    [new AuthError("FORBIDDEN"), 403, "FORBIDDEN"],
    [new Error("Unauthorized"), 401, "UNAUTHORIZED"],
    [new Error("REQUEST_FAILED"), 500, "INTERNAL_ERROR"],
    [new Error("TEAM_NOT_FOUND"), 422, "TEAM_NOT_FOUND"],
    [new GateError(502, "upstream_error", "provider down"), 502, "UPSTREAM_ERROR"],
    [new GateError(403, "content_logged", "sharing hub logs content"), 403, "CONTENT_LOGGED"],
    [new GateError(403, "pii_inspected", "sharing hub inspects PII"), 403, "PII_INSPECTED"],
    [new GateError(503, "no_provider_key", "shared account held because host logs content"), 503, "NO_PROVIDER_KEY"],
    [ERR_UNKNOWN_GROUP, 404, "MODEL_NOT_FOUND"],
    [ERR_NOT_ASSIGNED, 403, "ACCOUNT_NOT_ASSIGNED"],
    [ERR_ALL_PAUSED, 503, "NO_HEALTHY_DEPLOYMENT"],
    [Object.assign(new Error("request body is too large"), { status: 413 }), 413, "PAYLOAD_TOO_LARGE"],
    [new Error("connect ECONNREFUSED 10.0.0.1"), 500, "INTERNAL_ERROR"],
  ];
  for (const [err, status, code] of cases) {
    const res = problemFromError(req, err);
    const body = await res.json();
    assert.equal(res.status, status, code);
    assert.equal(body.code, code);
    assert.doesNotMatch(body.detail, /ECONNREFUSED/);
  }
  const parsed = z.object({ alias: z.string().min(1), "a/b": z.number() }).safeParse({ alias: "", "a/b": "x" });
  assert.equal(parsed.success, false);
  const invalid = await problemFromError(req, parsed.error).json();
  assert.equal(invalid.status, 422);
  assert.deepEqual(
    invalid.errors.map((item: { pointer: string }) => item.pointer),
    ["#/alias", "#/a~1b"],
  );
});

test("every error code the HTTP surfaces can emit is in the problem catalog", () => {
  const sources = [
    ...walk(path.join(root, "src/app/api")),
    ...walk(path.join(root, "src/app/internal-api")),
    ...[
      "keys/manage.ts",
      "usage/dashboard.ts",
      "models/groups.ts",
      "models/templates.ts",
      "providers/connections.ts",
      "connect/shares.ts",
      "connect/links.ts",
      "tenancy/structure.ts",
      "tenancy/budgets.ts",
      "tenancy/guards.ts",
      "reports/manage.ts",
      "pricing/markups.ts",
      "gateway/request-logs/explorer.ts",
      "mcp/key-access.ts",
      "app-api/http.ts",
      "app-api/sign-in.ts",
      "app-api/instance.ts",
      "auth/app-sessions.ts",
      "auth/sign-in.ts",
      "auth/sign-in-transport.ts",
      "auth/login-challenge.ts",
      "auth/second-factor.ts",
      "auth/local-sign-in.ts",
      "auth/throttle.ts",
      "auth/totp.ts",
      "auth/session.ts",
      "auth/workspace.ts",
      "auth/guards.ts",
      "tenancy/company-children.ts",
      "tenancy/company-console.ts",
      "reports/company-reports.ts",
      "models/group-patch.ts",
      "models/catalog-patch.ts",
      "gateway/request-logs/log-export.ts",
      "export/request-log-export.ts",
      "gateway/endpoints/api-try.ts",
      "mcp/draft-form.ts",
      "rag/knowledge.ts",
      "app-api/authorization.ts",
      "auth/self-service-requests.ts",
      "settings/mobile-app.ts",
      "settings/sign-in.ts",
      "settings/compliance-archive.ts",
      "settings/backups.ts",
      "settings/catalog.ts",
      "models/aliases.ts",
      "rag/console.ts",
      "rag/sync/connections.ts",
      "mcp/servers.ts",
      "mcp/server-oauth.ts",
      "mcp/catalog.ts",
      "mcp/personal-credentials.ts",
      "mcp/instances.ts",
      "mcp/instance-store.ts",
      "mcp/docs-build.ts",
      "app-api/mcp-instances.ts",
      "tool-setup/tickets.ts",
      "usage/explorer.ts",
      "settings/guardrail-stats.ts",
      "models/feature-model-test.ts",
      "updates/updater.ts",
      "auth/roles.ts",
      "chat/conversations.ts",
      "chat/attachments.ts",
      "chat/run.ts",
      "chat/setup.ts",
      "embed/widgets.ts",
      "providers/reset-cooldown.ts",
      "providers/window-kickoff.ts",
    ].map((file) => path.join(root, "src/lib", file)),
  ];
  const codes = new Set<string>();
  for (const file of sources) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(
      /(?:actionFail|new Error|new AuthError|problemResponse\(req,|new ApiProblem)\(?\s*"([A-Z][A-Z0-9_]+)"/g,
    )) {
      codes.add(match[1]!);
    }
  }
  assert.ok(codes.size > 20);
  const missing = [...codes].filter((code) => !isProblemCode(code) && code !== "REQUEST_FAILED");
  assert.deepEqual(missing, []);
  const expected: Record<string, number> = {
    EMBEDDING_MODEL_REQUIRED: 422,
    MODEL_ROLE: 422,
    UNKNOWN_MODEL: 422,
    MODEL_NOT_ROUTABLE: 422,
    SOURCE_KIND_UNAVAILABLE: 422,
    CRAWL_FETCH_FAILED: 502,
    MCP_SECRET_REQUIRED: 422,
    DOMAIN_TAKEN: 409,
    SLUG_TAKEN: 409,
    CLIENT_SECRET_REQUIRED: 422,
    CONNECTION_KEY_INVALID: 422,
    CONNECTION_THUMBPRINT_REQUIRED: 422,
    CONNECTION_SITE_REQUIRED: 409,
    CONNECTION_SITE_MISSING: 409,
    ARCHIVE_RUN_MISSING: 404,
    MCP_OAUTH_APP_URL: 409,
    MCP_URL_INVALID: 422,
    MCP_URL_INSECURE: 422,
    MCP_URL_BLOCKED: 422,
    MCP_PERSONAL_NOT_ALLOWED: 422,
    MCP_INSTANCE_SLUG_TAKEN: 409,
    MCP_BUILD_BUSY: 409,
    SETUP_TICKET_INVALID: 401,
    SETUP_TOOL_UNSUPPORTED: 422,
    MODEL_REQUIRED: 422,
    UPDATER_OFFLINE: 503,
    UPDATER_RECOVERY_REQUIRED: 409,
    UPDATER_PINNED: 409,
    NAME_REQUIRED: 422,
    ROLE_EXISTS: 409,
    ROLE_CHANGED: 409,
    ROLE_IN_USE: 409,
    ROLE_PROTECTED: 403,
    ROLE_NOT_TEMPLATE: 422,
    CHAT_BUSY: 409,
    VISION_UNSUPPORTED: 422,
    EMBED_LIMIT_REACHED: 409,
    EMBED_TARGET_REQUIRED: 422,
    EMBED_ORIGIN_INVALID: 422,
    EMBED_EXPIRY_INVALID: 422,
  };
  for (const [code, status] of Object.entries(expected)) {
    assert.equal(isProblemCode(code), true, code);
    assert.equal(problemSpec(code).status, status, code);
  }
  assert.equal(problemSpec("NOT_IN_CATALOG", 503).status, 503);
});

test("limit waits read as short relative durations", () => {
  assert.equal(waitText(0), "1m");
  assert.equal(waitText(59_000), "1m");
  assert.equal(waitText(45 * 60_000), "45m");
  assert.equal(waitText(90 * 60_000), "1h 30m");
  assert.equal(waitText(5 * 3_600_000), "5h");
  assert.equal(waitText(26 * 3_600_000), "1d 2h");
  assert.equal(waitText(7 * 24 * 3_600_000), "7d");
});

test("exhausted subscription accounts become a rate limit error naming the provider and the next reset", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const retryAt = now + 2 * 3_600_000 + 15 * 60_000;
  assert.equal(
    limitMessage({ retryAt, limited: true, kinds: ["claude"] }, now),
    "all Claude subscription (Claude Code) accounts that serve this model have reached their usage limit; the next one is available again at 2026-01-01T14:15:00.000Z (in 2h 15m)",
  );
  assert.match(limitMessage({ retryAt, limited: true, kinds: [] }, now), /^all deployments for this model are rate limited; /);
  const limited = toGateError(waitingError({ retryAt, limited: true, kinds: ["codex", "claude"] }));
  assert.equal(limited.status, 429);
  assert.equal(limited.code, "rate_limit_exceeded");
  assert.equal(limited.type, "rate_limit_error");
  assert.equal(limited.retryAt, retryAt);
  assert.match(limited.message, /ChatGPT subscription \(Codex\) and Claude subscription \(Claude Code\)/);
  const cooling = toGateError(waitingError({ retryAt: now + 10_000, limited: false, kinds: [] }));
  assert.equal(cooling.status, 503);
  assert.equal(cooling.code, "no_healthy_deployment");
  assert.equal(cooling.retryAt, now + 10_000);
  assert.equal(toGateError(ERR_NO_HEALTHY).retryAt, null);
});

test("retry headers tell clients how long to wait and stop blind retries on long limits", () => {
  const now = 1_700_000_000_000;
  const soon = new GateError(429, "rate_limit_exceeded", "rpm exceeded", { retryAt: now + 12_400 });
  assert.deepEqual(retryHeaders(soon, now), { "retry-after": "13", "x-should-retry": "true" });
  const later = new GateError(429, "rate_limit_exceeded", "limit", { retryAt: now + 3_600_000 });
  assert.deepEqual(retryHeaders(later, now), { "retry-after": "3600", "x-should-retry": "false" });
  const past = new GateError(503, "no_healthy_deployment", "cooling", { retryAt: now - 5_000 });
  assert.deepEqual(retryHeaders(past, now), { "retry-after": "1", "x-should-retry": "true" });
  assert.deepEqual(retryHeaders(new GateError(429, "rate_limit_exceeded", "rpm exceeded"), now), {});
  assert.deepEqual(retryHeaders(new GateError(400, "invalid_request", "bad", { retryAt: now + 1_000 }), now), {});
});

test("long limits carry their reset in the Claude Code and Codex formats", () => {
  const now = 1_700_000_000_000;
  const resetsAt = (now + 3_600_000) / 1000;
  const later = new GateError(429, "rate_limit_exceeded", "limit", { retryAt: now + 3_600_000 });
  assert.equal(usageLimitReset(later, now), resetsAt);
  assert.deepEqual(openAIErrorBody(later, now), {
    error: {
      message: "limit",
      type: "usage_limit_reached",
      param: null,
      code: "rate_limit_exceeded",
      resets_at: resetsAt,
      resets_in_seconds: 3600,
    },
  });
  assert.deepEqual(usageLimitHeaders(later, true, now), {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(resetsAt),
    "anthropic-ratelimit-unified-overage-disabled-reason": "unknown",
  });
  assert.deepEqual(usageLimitHeaders(later, false, now), {
    "x-codex-primary-used-percent": "100",
    "x-codex-primary-reset-at": String(resetsAt),
  });
  const soon = new GateError(429, "rate_limit_exceeded", "rpm exceeded", { retryAt: now + 60_000 });
  const refused = new GateError(429, "upstream_error", "not entitled", { retryAt: now + 3_600_000, requestScoped: true });
  const cooling = new GateError(503, "no_healthy_deployment", "cooling", { retryAt: now + 3_600_000 });
  for (const err of [soon, refused, cooling, new GateError(429, "rate_limit_exceeded", "rpm exceeded")]) {
    assert.equal(usageLimitReset(err, now), null);
    assert.deepEqual(usageLimitHeaders(err, true, now), {});
    assert.deepEqual(usageLimitHeaders(err, false, now), {});
    assert.equal("resets_at" in openAIErrorBody(err, now).error, false);
  }
  assert.equal(openAIErrorBody(soon, now).error.type, "rate_limit_error");
});

test("gateResponse sends retry headers in both error shapes", async () => {
  const err = new GateError(429, "rate_limit_exceeded", "all accounts limited", { retryAt: Date.now() + 7_200_000 });
  const reset = String(Math.ceil(err.retryAt! / 1000));
  const anthropic = gateResponse(err, new Request("http://hub.local/v1/messages", { method: "POST" }));
  assert.equal(anthropic.status, 429);
  assert.equal((await anthropic.json()).error.type, "rate_limit_error");
  assert.ok(Number(anthropic.headers.get("retry-after")) > 7_000);
  assert.equal(anthropic.headers.get("x-should-retry"), "false");
  assert.equal(anthropic.headers.get("anthropic-ratelimit-unified-status"), "rejected");
  assert.equal(anthropic.headers.get("anthropic-ratelimit-unified-reset"), reset);
  assert.equal(anthropic.headers.get("anthropic-ratelimit-unified-overage-disabled-reason"), "unknown");
  assert.equal(anthropic.headers.get("anthropic-ratelimit-unified-representative-claim"), null);
  assert.equal(anthropic.headers.get("x-codex-primary-reset-at"), null);
  const openai = gateResponse(err, new Request("http://hub.local/v1/responses", { method: "POST" }));
  assert.equal(openai.headers.get("x-should-retry"), "false");
  assert.equal(openai.headers.get("x-codex-primary-used-percent"), "100");
  assert.equal(openai.headers.get("x-codex-primary-reset-at"), reset);
  assert.equal(openai.headers.get("anthropic-ratelimit-unified-status"), null);
  const body = (await openai.json()).error;
  assert.equal(body.code, "rate_limit_exceeded");
  assert.equal(body.type, "usage_limit_reached");
  assert.equal(String(body.resets_at), reset);
});

test("a restarting gateway answers a short retry in both shapes, never a usage limit", async () => {
  const err = restartingError();
  for (const url of ["http://hub.local/v1/messages", "http://hub.local/v1/responses"]) {
    const res = gateResponse(err, new Request(url, { method: "POST" }));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), String(DRAIN_RETRY_SECONDS));
    assert.equal(res.headers.get("x-should-retry"), "true");
    assert.equal(res.headers.get("anthropic-ratelimit-unified-status"), null);
    assert.equal(res.headers.get("x-codex-primary-reset-at"), null);
  }
  const anthropic = await gateResponse(err, new Request("http://hub.local/v1/messages", { method: "POST" })).json();
  assert.equal(anthropic.error.type, "api_error");
  const openai = (await gateResponse(err, new Request("http://hub.local/v1/responses", { method: "POST" })).json()).error;
  assert.equal(openai.code, "server_restarting");
  assert.equal(openai.type, "api_error");
  assert.equal(shouldAlert(err), false);
});
