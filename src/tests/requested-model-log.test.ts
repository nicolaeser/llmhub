import { gateway, gatewayRequest, groupRow, MODEL, resetGateway, virtualKeyRow } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import { recordedFilter, rowMatches } from "./support/recorded-where";
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { explicitDisplay } from "@/lib/export/display";
import { requestLogDocument } from "@/lib/export/request-log-export";
import { logFilterParams, logFiltersFromSearch, parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import { requestLogWhere } from "@/lib/gateway/request-logs/request-log-where";
import { forgetModelNames } from "@/lib/gateway/routing/name-route";
import { readQuery } from "@/lib/management/http";
import { serializeRequestLog } from "@/lib/management/serialize";
import { logsQuerySchema } from "@/schemas/management";
import type { JsonMap } from "@/types/gateway";
import type { RequestLogDetail, RequestLogRow } from "@/types/logs";

const QWEN = "qwen4-35b-a3b";
const QWEN_EXTRA = "qwen-local";
const GPT = "gpt-5.5";

beforeEach(() => {
  resetGateway();
  forgetModelNames();
  gateway.groups.set(QWEN, groupRow(QWEN, { extraNames: [QWEN_EXTRA] }));
  gateway.groups.set(GPT, groupRow(GPT, { variants: ["fast"] }));
});

afterEach(() => {
  gateway.groups.clear();
  gateway.groups.set(MODEL, groupRow(MODEL));
  forgetModelNames();
});

function createdLogs(): { model: string; requestedModel: string }[] {
  return recordedDb.called("RequestLog", "create").map((call) => {
    const data = call.data as { model: string; requestedModel: string };
    return { model: data.model, requestedModel: data.requestedModel };
  });
}

async function postChat(body: JsonMap, path = "/api/v1/chat/completions"): Promise<Response> {
  const { POST } = path.startsWith("/api/subscription")
    ? await import("@/app/api/subscription/v1/chat/completions/route")
    : await import("@/app/api/v1/chat/completions/route");
  return POST(gatewayRequest(path, body));
}

function sampleRow(overrides: Partial<RequestLogRow> = {}): RequestLogRow {
  return {
    id: "log_1",
    createdAt: "2026-12-07T08:00:00.000Z",
    model: QWEN,
    requestedModel: QWEN_EXTRA,
    endpoint: "/v1/chat/completions",
    stream: false,
    status: 200,
    outcome: "ok",
    latencyMs: 120,
    keyId: "key_1",
    keyLabel: "Primary",
    userId: "user_1",
    userLabel: "ada",
    memberId: "",
    memberLabel: "",
    teamId: "",
    orgId: "org_1",
    projectId: "",
    promptTokens: 10,
    completionTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.01,
    piiMode: "",
    piiInput: [],
    piiOutput: [],
    guardInput: [],
    guardOutput: [],
    labels: [],
    hasContent: false,
    contentSkip: "",
    system: "",
    sessionId: "",
    agent: "",
    ...overrides,
  };
}

function sampleDetail(overrides: Partial<RequestLogDetail> = {}): RequestLogDetail {
  return {
    ...sampleRow(),
    teamLabel: "",
    orgLabel: "Acme",
    projectLabel: "",
    deploymentId: "dep_1",
    provider: "openai",
    upstreamModel: QWEN,
    affinity: "",
    affinityKey: "",
    tag: "",
    error: "",
    piiRestore: null,
    canViewContent: false,
    replayable: false,
    content: null,
    ...overrides,
  };
}

test("chat requests with extra names record canonical model and original requestedModel", async () => {
  gateway.key = virtualKeyRow({ models: [QWEN] });
  const res = await postChat({ model: "Qwen-Local", messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(createdLogs(), [{ model: QWEN, requestedModel: QWEN_EXTRA }]);
});

test("chat requests with model variants record base model and requested variant name", async () => {
  gateway.key = virtualKeyRow({ models: [GPT] });
  const res = await postChat({ model: `${GPT}-fast`, messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(createdLogs(), [{ model: GPT, requestedModel: `${GPT}-fast` }]);
});

test("chat requests with api/ route prefix preserve the prefix in requestedModel", async () => {
  gateway.key = virtualKeyRow({ models: [GPT, QWEN] });
  const direct = await postChat(
    { model: `api/${GPT}`, messages: [{ role: "user", content: "hi" }] },
    "/api/subscription/v1/chat/completions",
  );
  assert.equal(direct.status, 200);
  const aliased = await postChat(
    { model: `api/${QWEN_EXTRA}`, messages: [{ role: "user", content: "hi" }] },
    "/api/subscription/v1/chat/completions",
  );
  assert.equal(aliased.status, 200);
  assert.deepEqual(createdLogs(), [
    { model: GPT, requestedModel: `api/${GPT}` },
    { model: QWEN, requestedModel: `api/${QWEN_EXTRA}` },
  ]);
});

test("media requests with extra names record canonical model and requestedModel", async () => {
  gateway.key = virtualKeyRow({ models: [QWEN] });
  const { POST } = await import("@/app/api/v1/images/generations/route");
  const res = await POST(gatewayRequest("/api/v1/images/generations", { model: QWEN_EXTRA, prompt: "a lighthouse" }));
  assert.equal(res.status, 200);
  assert.deepEqual(createdLogs(), [{ model: QWEN, requestedModel: QWEN_EXTRA }]);
});

test("direct canonical requests store matching model and requestedModel", async () => {
  gateway.key = virtualKeyRow({ models: [GPT] });
  const res = await postChat({ model: GPT, messages: [{ role: "user", content: "hi" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(createdLogs(), [{ model: GPT, requestedModel: GPT }]);
});

test("requestLogWhere filters by requestedModel and query helpers round-trip it", async () => {
  const filters = parseLogFilters({ requested_model: `  ${QWEN_EXTRA}  ` });
  assert.equal(filters.requestedModel, QWEN_EXTRA);
  assert.equal(logFilterParams(filters).requestedModel, QWEN_EXTRA);
  assert.deepEqual(logFiltersFromSearch(`?requestedModel=${encodeURIComponent(QWEN_EXTRA)}`), filters);

  const where = await recordedFilter("RequestLog", requestLogWhere(filters, {}));
  const base = {
    userId: "u1",
    keyId: "k1",
    orgId: "org_1",
    model: QWEN,
    requestedModel: QWEN_EXTRA,
    status: 200,
    endpoint: "/v1/chat/completions",
    labels: [] as string[],
    sessionId: "",
    piiInput: [] as string[],
    piiOutput: [] as string[],
    createdAt: new Date("2026-12-07T08:00:00.000Z"),
  };
  assert.equal(rowMatches(base, where), true);
  assert.equal(rowMatches({ ...base, requestedModel: QWEN }, where), false);
  assert.equal(rowMatches({ ...base, requestedModel: "" }, where), false);
});

test("serializeRequestLog and management logsQuerySchema expose requested_model", () => {
  assert.equal(serializeRequestLog(sampleRow({ requestedModel: QWEN_EXTRA })).requested_model, QWEN_EXTRA);
  assert.equal(serializeRequestLog(sampleRow({ requestedModel: "" })).requested_model, null);
  const parsed = readQuery(
    new Request(`http://hub.local/api/mgmt/logs/requests?requested_model=${QWEN_EXTRA}`),
    logsQuerySchema,
  );
  assert.equal(parsed.requested_model, QWEN_EXTRA);
});

test("requestLogDocument includes requested model metadata only when it differs from resolved model", async () => {
  const en = await explicitDisplay("en", "UTC");
  const de = await explicitDisplay("de", "UTC");

  const diffEn = await requestLogDocument(sampleDetail({ model: QWEN, requestedModel: QWEN_EXTRA }), en);
  assert.ok(diffEn.fields.some((field) => field.label === "Requested model" && field.value === QWEN_EXTRA && field.mono));

  const diffDe = await requestLogDocument(sampleDetail({ model: QWEN, requestedModel: QWEN_EXTRA }), de);
  assert.ok(diffDe.fields.some((field) => field.label === "Angefragtes Modell" && field.value === QWEN_EXTRA && field.mono));

  const sameEn = await requestLogDocument(sampleDetail({ model: QWEN, requestedModel: QWEN }), en);
  assert.ok(!sameEn.fields.some((field) => field.label === "Requested model"));

  const emptyEn = await requestLogDocument(sampleDetail({ model: QWEN, requestedModel: "" }), en);
  assert.ok(!emptyEn.fields.some((field) => field.label === "Requested model"));
});
