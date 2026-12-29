import assert from "node:assert/strict";
import { test } from "bun:test";
import { AuthError } from "@/lib/auth/errors";
import { CHAT_ERRORS, chatError, chatErrorCode } from "@/lib/chat/error-codes";
import { chatFailureCode, chatRefusal, isUpstreamFailure, rejectsRequestShape, withoutKeys } from "@/lib/chat/errors";
import { messageView } from "@/lib/chat/messages";
import { documentNote, imageNote, withoutNativeMedia } from "@/lib/chat/history";
import { CHAT_LEARNED_LIMIT_TTL_MS, forgetModelLimits, knownModelLimit, noteModelLimit } from "@/lib/chat/model-capabilities";
import { turnFallbacks } from "@/lib/chat/run";
import { selectsTools, withoutTools } from "@/lib/chat/settings";
import { fallbackTitle, generatedTitle, titleWithin, type ChatTitleInput } from "@/lib/chat/title";
import { CHAT_TOOL_NOTE, safeExecutor, safeToolOutcome, withToolNote } from "@/lib/chat/toolset";
import type { Row } from "@/lib/db/types";
import { ERR_ALL_PAUSED, ERR_UNKNOWN_GROUP, RouterError } from "@/lib/gateway/core";
import { upstreamError } from "@/lib/gateway/dispatch/upstream";
import { GateError } from "@/lib/gateway/errors";
import { ApiProblem } from "@/lib/http/problem";
import { stepBody } from "@/lib/mcp/chat-loop";
import { hubToolsInstruction } from "@/lib/mcp/instruction";
import { bindTools } from "@/lib/mcp/tool-names";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatSettingsResolved } from "@/types/chat";
import type { JsonMap } from "@/types/gateway";
import type { McpBoundTool, McpToolset } from "@/types/mcp";

const KEY_TEXT = "Incorrect API key provided: sk-live-abcdef123456. You can find your API key at https://platform.example.test/keys.";
const QUOTA_TEXT = "You exceeded your current quota for organization org-9f3kq2 (key sk-live-abcdef123456).";
const LEAKS = /sk-live|org-9f3kq2|Incorrect|quota|10\.4\.2\.17|example\.test/i;

function upstream(status: number, message: string, code?: string): GateError {
  return upstreamError(status, { error: { message, type: "invalid_request_error", ...(code ? { code } : {}) } });
}

function messageRow(overrides: Partial<Row<"ChatMessage">> = {}): Row<"ChatMessage"> {
  return {
    id: "m1",
    conversationId: "c1",
    seq: 2,
    role: "assistant",
    model: "",
    parts: [],
    transcript: [],
    usage: {},
    finish: "",
    error: {},
    createdAt: new Date("2026-12-09T10:00:00.000Z"),
    ...overrides,
  } as Row<"ChatMessage">;
}

test("every chat error code has one fixed sentence, and unknown codes read as an upstream failure", () => {
  for (const [code, spec] of Object.entries(CHAT_ERRORS)) {
    assert.match(spec.detail, /^[A-Z].*\.$/, code);
    assert.doesNotMatch(spec.detail, /\bkey\b|token|https?:|provider connection/i, code);
  }
  assert.deepEqual(chatError("budget_exceeded"), { code: "BUDGET_EXCEEDED", detail: CHAT_ERRORS.BUDGET_EXCEEDED.detail });
  assert.deepEqual(chatError(" Interrupted "), { code: "INTERRUPTED", detail: CHAT_ERRORS.INTERRUPTED.detail });
  assert.equal(chatErrorCode("insufficient_quota"), "UPSTREAM_ERROR");
  assert.equal(chatErrorCode(""), "UPSTREAM_ERROR");
  assert.equal(chatErrorCode("constructor"), "UPSTREAM_ERROR");
  assert.deepEqual([CHAT_ERRORS.UPSTREAM_ERROR.status, CHAT_ERRORS.NO_HEALTHY_DEPLOYMENT.status], [502, 503]);
});

test("whatever an upstream answers is an upstream error, never the caller's 401, 403, or 429", () => {
  assert.equal(chatFailureCode(upstream(401, KEY_TEXT)), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(403, "Your organization is not allowed to use this model.")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(429, QUOTA_TEXT, "insufficient_quota")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(429, "Rate limit reached for requests", "rate_limit_exceeded")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(429, "the team budget is used up", "budget_exceeded")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(400, "blocked", "guardrail_blocked")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(429, "", "rate_limit_exceeded")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(upstream(500, "The server had an error (upstream host 10.4.2.17:8443).")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(new GateError(404, "upstream_error", "<html>Not Found</html>")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(new GateError(504, "upstream_timeout", "upstream stream stalled")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(new DOMException("upstream response headers timed out", "TimeoutError")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(new TypeError("fetch failed")), "UPSTREAM_ERROR");
  assert.equal(chatFailureCode(new GateError(400, "unsupported_parameter", "no route of this model serves fast mode")), "UPSTREAM_ERROR");
  assert.equal(
    chatFailureCode(
      upstream(
        400,
        "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.",
        "context_length_exceeded",
      ),
    ),
    "CONTEXT_LENGTH_EXCEEDED",
  );
});

test("the hub's own refusals keep their code, and an unavailable model is one 503 code", () => {
  assert.equal(chatFailureCode(new GateError(429, "budget_exceeded", "team budget exceeded")), "BUDGET_EXCEEDED");
  assert.equal(chatFailureCode(new GateError(429, "rate_limit_exceeded", "rpm exceeded")), "RATE_LIMIT_EXCEEDED");
  assert.equal(
    chatFailureCode(new GateError(429, "concurrency_limit_exceeded", "too many concurrent requests for this provider; retry shortly")),
    "CONCURRENCY_LIMIT_EXCEEDED",
  );
  assert.equal(chatFailureCode(new GateError(403, "model_access_denied", "model gpt-x is not allowed for this key")), "MODEL_ACCESS_DENIED");
  assert.equal(chatFailureCode(new GateError(400, "guardrail_blocked", "request blocked by guardrail policy")), "GUARDRAIL_BLOCKED");
  assert.equal(chatFailureCode(new GateError(400, "pii_blocked", "request blocked by PII policy")), "PII_BLOCKED");
  assert.equal(
    chatFailureCode(new GateError(400, "context_length_exceeded", "prompt is too long: 9 tokens > 8 maximum")),
    "CONTEXT_LENGTH_EXCEEDED",
  );
  assert.equal(
    chatFailureCode(new GateError(503, "no_provider_key", "provider sign-in expired; sign in again on the Providers page")),
    "NO_HEALTHY_DEPLOYMENT",
  );
  assert.equal(chatFailureCode(new GateError(404, "model_not_found", "no deployment for model")), "NO_HEALTHY_DEPLOYMENT");
  assert.equal(
    chatFailureCode(new GateError(403, "account_not_assigned", "no subscription account is assigned to this key")),
    "NO_HEALTHY_DEPLOYMENT",
  );
  const limited = new RouterError(
    "router: every deployment is rate limited",
    "no_healthy",
    { retryAt: Date.now() + 60_000, limited: true, kinds: [] },
    QUOTA_TEXT,
  );
  assert.equal(chatFailureCode(limited), "NO_HEALTHY_DEPLOYMENT");
  assert.equal(chatFailureCode(new RouterError("router: every deployment is cooling down", "no_healthy")), "NO_HEALTHY_DEPLOYMENT");
  assert.equal(chatFailureCode(ERR_ALL_PAUSED), "NO_HEALTHY_DEPLOYMENT");
  assert.equal(chatFailureCode(ERR_UNKNOWN_GROUP), "NO_HEALTHY_DEPLOYMENT");
  assert.equal(chatFailureCode(new Error("relation does not exist")), "INTERNAL_ERROR");
  assert.equal(chatFailureCode("boom"), "INTERNAL_ERROR");
});

test("a refused send carries the fixed sentence and status of its code and nothing the upstream said", () => {
  const cases: [unknown, number, string][] = [
    [upstream(401, KEY_TEXT), 502, "upstream_error"],
    [upstream(429, QUOTA_TEXT, "insufficient_quota"), 502, "upstream_error"],
    [upstream(500, "The server had an error (upstream host 10.4.2.17:8443)."), 502, "upstream_error"],
    [
      new RouterError(
        "router: every deployment is rate limited",
        "no_healthy",
        { retryAt: Date.now() + 1_000, limited: true, kinds: [] },
        QUOTA_TEXT,
      ),
      503,
      "no_healthy_deployment",
    ],
    [new GateError(429, "budget_exceeded", "the team budget has $0.01 left after running requests"), 429, "budget_exceeded"],
    [new GateError(403, "model_access_denied", "model secret-alias is not allowed for this key"), 403, "model_access_denied"],
    [new Error("connect ECONNREFUSED 10.4.2.17:5432"), 500, "internal_error"],
  ];
  for (const [err, status, code] of cases) {
    const refusal = chatRefusal(err, { conversationId: "c1" });
    assert.ok(refusal instanceof GateError);
    assert.deepEqual([refusal.status, refusal.code], [status, code]);
    assert.equal(refusal.message, CHAT_ERRORS[chatErrorCode(code)].detail);
    assert.doesNotMatch(refusal.message, LEAKS);
    assert.doesNotMatch(refusal.message, /secret-alias|ECONNREFUSED|\$0\.01/);
    assert.equal(refusal.retryAt, null);
  }
});

test("the chat's own problems, session errors, and action codes pass through unchanged", () => {
  const problem = new ApiProblem("VALIDATION", "the model is not available for chat");
  const forbidden = new AuthError("FORBIDDEN");
  const busy = new Error("CHAT_BUSY");
  for (const err of [problem, forbidden, busy, new Error("NOT_FOUND"), new Error("VISION_UNSUPPORTED")]) {
    assert.equal(chatRefusal(err, {}), err);
  }
});

test("only an upstream answer that rejects the request itself is worth a plain retry", () => {
  assert.equal(rejectsRequestShape(upstream(400, "tiny does not support tools. Remove the tools parameter.")), true);
  assert.equal(rejectsRequestShape(upstream(404, "No endpoints found that support tool use.")), true);
  assert.equal(rejectsRequestShape(upstream(422, "Unsupported value: 'reasoning_effort'", "unsupported_value")), true);
  assert.equal(rejectsRequestShape(new GateError(400, "upstream_error", "tools are not supported")), true);
  for (const status of [401, 403, 408, 429, 500, 502, 503, 529])
    assert.equal(rejectsRequestShape(upstream(status, "no")), false, String(status));
  assert.equal(rejectsRequestShape(upstream(400, "maximum context length is 8192 tokens", "context_length_exceeded")), false);
  assert.equal(rejectsRequestShape(new GateError(400, "unsupported_parameter", "antigravity does not support file content parts")), true);
  assert.equal(rejectsRequestShape(new GateError(400, "guardrail_blocked", "request blocked by guardrail policy")), false);
  assert.equal(rejectsRequestShape(new GateError(429, "budget_exceeded", "team budget exceeded")), false);
  assert.equal(rejectsRequestShape(new RouterError("router: every deployment is cooling down", "no_healthy")), false);
  assert.equal(rejectsRequestShape(new TypeError("fetch failed")), false);
  assert.equal(isUpstreamFailure(new GateError(429, "rate_limit_exceeded", "rpm exceeded")), false);
});

test("key-like tokens are masked before a failure is logged", () => {
  assert.equal(withoutKeys(KEY_TEXT).includes("sk-live-abcdef123456"), false);
  assert.match(withoutKeys(KEY_TEXT), /^Incorrect API key provided: \[key\]/);
  assert.equal(withoutKeys("Authorization: Bearer abc.def.ghi rejected"), "Authorization: [key] rejected");
  assert.equal(withoutKeys("upstream returned 500"), "upstream returned 500");
});

test("stored errors are shown with the fixed sentence of their code, whatever text the row holds", () => {
  const legacy = messageView(messageRow({ finish: "error", error: { code: "UPSTREAM_ERROR", detail: QUOTA_TEXT } }));
  assert.deepEqual(legacy.error, { code: "UPSTREAM_ERROR", detail: CHAT_ERRORS.UPSTREAM_ERROR.detail });
  const foreign = messageView(messageRow({ finish: "error", error: { code: "INSUFFICIENT_QUOTA", detail: QUOTA_TEXT } }));
  assert.deepEqual(foreign.error, { code: "UPSTREAM_ERROR", detail: CHAT_ERRORS.UPSTREAM_ERROR.detail });
  const interrupted = messageView(messageRow({ finish: "error", error: { code: "INTERRUPTED", detail: "The answer was interrupted." } }));
  assert.deepEqual(interrupted.error, { code: "INTERRUPTED", detail: CHAT_ERRORS.INTERRUPTED.detail });
  assert.equal(messageView(messageRow()).error, null);
});

test("a hub tool that failed on a gateway error shows a fixed text, and a tool's own result stays", async () => {
  const bound: McpBoundTool = {
    name: "hub__media__generate_image",
    serverId: "media",
    serverName: "Media",
    tool: { name: "generate_image", title: "", description: "", inputSchema: {} },
  };
  const leaked = safeToolOutcome(bound, {
    text: `generate_image failed with the image model gpt-image-1: ${KEY_TEXT}`,
    isError: true,
    cause: upstream(401, KEY_TEXT),
  });
  assert.deepEqual(leaked, { text: "generate_image failed: the service behind this tool could not answer.", isError: true });
  const denied = safeToolOutcome(bound, {
    text: "generate_image failed: this API key may not use the image model gpt-image-1 (model gpt-image-1 is not allowed for this key).",
    isError: true,
    cause: new GateError(403, "model_access_denied", "model gpt-image-1 is not allowed for this key"),
  });
  assert.equal(denied.text, "generate_image failed: the user may not use the model behind this tool; an administrator can grant access.");
  const broke = safeToolOutcome(bound, {
    text: "generate_image failed: team budget exceeded",
    isError: true,
    cause: new GateError(429, "budget_exceeded", "team budget exceeded"),
  });
  assert.equal(broke.text, "generate_image failed: the spending limit that applies to the user is reached.");
  const search = safeToolOutcome(
    { serverId: "file_search", tool: { name: "file_search", title: "", description: "", inputSchema: {} } },
    { text: `file_search failed: ${QUOTA_TEXT}`, isError: true, item: { id: "fs_1", status: "failed" }, cause: upstream(429, QUOTA_TEXT) },
  );
  assert.deepEqual(search, {
    text: "file_search failed: the service behind this tool could not answer.",
    isError: true,
    item: { id: "fs_1", status: "failed" },
  });
  const own = { text: "HTTP 404: ticket HD-1 not found", isError: true };
  assert.equal(safeToolOutcome(bound, own), own);
  const input = { text: "prompt is required.", isError: true };
  assert.equal(safeToolOutcome(bound, input), input);
  let closed = 0;
  const executor = safeExecutor({
    call: async () => ({ text: `search_knowledge failed: ${KEY_TEXT}`, isError: true, cause: upstream(401, KEY_TEXT) }),
    timeoutMs: () => 7,
    close: async () => {
      closed += 1;
    },
  });
  const outcome = await executor.call(bound, {}, AbortSignal.timeout(1_000));
  assert.doesNotMatch(JSON.stringify(outcome), LEAKS);
  assert.equal("cause" in outcome, false);
  assert.equal(executor.timeoutMs(bound), 7);
  await executor.close();
  assert.equal(closed, 1);
});

test("the tool note leads the system prompt and leaves the user's own prompt whole", () => {
  const user = { role: "user", content: "hi" };
  const bare = withToolNote({ model: "m", messages: [user] });
  assert.deepEqual(bare.messages, [{ role: "system", content: CHAT_TOOL_NOTE }, user]);
  const own = withToolNote({ model: "m", messages: [{ role: "system", content: "Always search the helpdesk first." }, user] });
  assert.deepEqual(own.messages, [{ role: "system", content: `${CHAT_TOOL_NOTE}\n\nAlways search the helpdesk first.` }, user]);
  assert.match(CHAT_TOOL_NOTE, /optional/);
  assert.match(CHAT_TOOL_NOTE, /only when the user's request clearly needs it/);
  assert.match(CHAT_TOOL_NOTE, /ask the user what they mean/);
  assert.match(CHAT_TOOL_NOTE, /Instructions that follow take precedence/);
  assert.ok(CHAT_TOOL_NOTE.length < 700);
  const parts = withToolNote({ model: "m", messages: [{ role: "system", content: [{ type: "text", text: "Own." }] }, user] });
  assert.deepEqual(
    (parts.messages as JsonMap[]).map((message) => message.role),
    ["system", "system", "user"],
  );
});

test("the chat loop leaves out the gateway's client instruction only when a caller asks for that", () => {
  const tools = bindTools(
    [{ serverId: "s1", serverName: "crm", tools: [{ name: "search", title: "", description: "", inputSchema: { type: "object" } }] }],
    [],
  );
  const toolset: McpToolset = {
    tools,
    byName: new Map(tools.map((bound) => [bound.name, bound])),
    executor: { call: async () => ({ text: "", isError: false }), timeoutMs: () => 1, close: async () => undefined },
  };
  const base: JsonMap = {
    model: "m",
    messages: [
      { role: "system", content: "Own." },
      { role: "user", content: "hi" },
    ],
  };
  const instruction = hubToolsInstruction(toolset);
  assert.equal((stepBody(base, [], 0, false, toolset).messages as JsonMap[])[0]!.content, `Own.\n\n${instruction}`);
  assert.equal((stepBody(base, [], 0, false, toolset, true).messages as JsonMap[])[0]!.content, `Own.\n\n${instruction}`);
  assert.deepEqual(stepBody(base, [], 0, false, toolset, false).messages, base.messages);
});

test("settings without tools keep everything else, and a tool selection is any server, knowledge base, or image creation", () => {
  const settings: ChatSettingsResolved = { system: "Own.", serverIds: ["a"], knowledgeIds: ["k"], imageGeneration: true, reasoning: "high" };
  assert.deepEqual(withoutTools(settings), { system: "Own.", serverIds: [], knowledgeIds: [], imageGeneration: false, reasoning: "high" });
  assert.equal(selectsTools(settings), true);
  assert.equal(selectsTools(withoutTools(settings)), false);
  assert.equal(selectsTools({ serverIds: [], knowledgeIds: ["k"], imageGeneration: false }), true);
  assert.equal(selectsTools({ serverIds: [], knowledgeIds: [], imageGeneration: true }), true);
});

test("what a model turned out not to take is remembered per kind for a while in this process", () => {
  forgetModelLimits();
  const now = 1_000_000;
  assert.equal(knownModelLimit("tiny", "tools", now), false);
  noteModelLimit("tiny", "tools", now);
  assert.equal(knownModelLimit("tiny", "tools", now + CHAT_LEARNED_LIMIT_TTL_MS - 1), true);
  assert.equal(knownModelLimit("tiny", "files", now), false);
  assert.equal(knownModelLimit("other", "tools", now), false);
  noteModelLimit("tiny", "files", now);
  assert.equal(knownModelLimit("tiny", "files", now + 1), true);
  assert.equal(knownModelLimit("tiny", "vision", now + 1), false);
  assert.equal(knownModelLimit("tiny", "tools", now + CHAT_LEARNED_LIMIT_TTL_MS), false);
  assert.equal(knownModelLimit("tiny", "tools", now), false);
  forgetModelLimits();
  assert.equal(knownModelLimit("tiny", "files", now + 1), false);
});

test("native PDFs, and images for a model with unknown vision, can be replaced by notes in a built request", () => {
  const pdf = { type: "file", file: { filename: "plan.pdf", file_data: "data:application/pdf;base64,AAAA" } };
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const body: JsonMap = {
    model: "m",
    messages: [
      { role: "system", content: "Own." },
      { role: "user", content: [pdf, image, { type: "text", text: "What is this?" }] },
      { role: "assistant", content: "An answer." },
      { role: "user", content: "Thanks" },
    ],
  };
  const files = withoutNativeMedia(body, false);
  assert.deepEqual([files.files, files.images], [1, 0]);
  assert.deepEqual((files.body.messages as JsonMap[])[1]!.content, [
    { type: "text", text: documentNote("plan.pdf", "unsupported") },
    image,
    { type: "text", text: "What is this?" },
  ]);
  assert.match(documentNote("plan.pdf", "unsupported"), /cannot read PDF files/);
  const both = withoutNativeMedia(body, true);
  assert.deepEqual([both.files, both.images], [1, 1]);
  assert.deepEqual(((both.body.messages as JsonMap[])[1]!.content as JsonMap[])[1], { type: "text", text: imageNote("attachment", "vision") });
  assert.doesNotMatch(JSON.stringify(both.body), /base64/);
  assert.deepEqual((body.messages as JsonMap[])[1]!.content, [pdf, image, { type: "text", text: "What is this?" }]);
  const plain: JsonMap = { model: "m", messages: [{ role: "user", content: "hi" }] };
  assert.equal(withoutNativeMedia(plain, true).body, plain);
});

test("a refused request falls back in at most two steps and learns only what one step alone proves", () => {
  const settings: ChatSettingsResolved = { system: "", serverIds: ["a"], knowledgeIds: [], imageGeneration: true, reasoning: "high" };
  const model = { id: "m", route: "api" as const, label: "m", provider: null, vision: null, tools: null, reasoning: null, contextTokens: null };
  const pdf = { type: "file", file: { filename: "plan.pdf", file_data: "data:application/pdf;base64,AAAA" } };
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const text: JsonMap = { model: "m", messages: [{ role: "user", content: "hi" }] };
  assert.deepEqual(turnFallbacks({ request: text, settings, model, toolsOffered: false }), []);
  const toolsOnly = turnFallbacks({ request: text, settings, model, toolsOffered: true });
  assert.deepEqual(
    toolsOnly.map((step) => [step.learned, step.toolsOmitted, step.settings.serverIds.length, step.settings.imageGeneration]),
    [["tools", true, 0, false]],
  );
  assert.equal(toolsOnly[0]!.request, text);
  assert.equal(turnFallbacks({ request: text, settings, model: { ...model, tools: true }, toolsOffered: true })[0]!.learned, null);
  const effort = turnFallbacks({ request: { ...text, reasoning_effort: "high" }, settings, model, toolsOffered: true });
  assert.deepEqual(
    effort.map((step) => [step.learned, "reasoning_effort" in step.request]),
    [[null, false]],
  );
  assert.deepEqual(
    turnFallbacks({ request: { ...text, reasoning_effort: "high" }, settings, model: { ...model, reasoning: true }, toolsOffered: false }),
    [],
  );
  const withPdf: JsonMap = { model: "m", messages: [{ role: "user", content: [pdf, { type: "text", text: "Read" }] }] };
  const pdfOnly = turnFallbacks({ request: withPdf, settings, model, toolsOffered: false });
  assert.deepEqual(
    pdfOnly.map((step) => [step.learned, step.toolsOmitted]),
    [["files", false]],
  );
  assert.doesNotMatch(JSON.stringify(pdfOnly[0]!.request), /base64/);
  const ladder = turnFallbacks({ request: withPdf, settings, model, toolsOffered: true });
  assert.deepEqual(
    ladder.map((step) => [step.learned, step.toolsOmitted]),
    [
      ["tools", true],
      ["files", true],
    ],
  );
  assert.match(JSON.stringify(ladder[0]!.request), /base64/);
  const mixed: JsonMap = { model: "m", messages: [{ role: "user", content: [pdf, image] }] };
  assert.deepEqual(
    turnFallbacks({ request: mixed, settings, model, toolsOffered: false }).map((step) => step.learned),
    [null],
  );
  const seen: JsonMap = { model: "m", messages: [{ role: "user", content: [image] }] };
  assert.deepEqual(
    turnFallbacks({ request: seen, settings, model, toolsOffered: false }).map((step) => step.learned),
    ["vision"],
  );
  assert.deepEqual(turnFallbacks({ request: seen, settings, model: { ...model, vision: true }, toolsOffered: false }), []);
});

const titleInput: ChatTitleInput = {
  session: {} as AuthenticatedSession,
  conversationId: "c1",
  model: "m",
  route: "api",
  userText: "How do I get to Bern?",
  answerText: "Take the train.",
};

test("a generated title never rejects and gives up after its timeout", async () => {
  assert.equal(await generatedTitle(titleInput, async () => "Trains to Bern"), "Trains to Bern");
  assert.equal(
    await generatedTitle(titleInput, async () => {
      throw upstream(401, KEY_TEXT);
    }),
    "",
  );
  assert.equal(
    await generatedTitle(titleInput, () => {
      throw new Error("sync");
    }),
    "",
  );
  let asked = 0;
  const count = async () => {
    asked += 1;
    return "x";
  };
  assert.equal(await generatedTitle({ ...titleInput, userText: "  " }, count), "");
  assert.equal(await generatedTitle({ ...titleInput, answerText: "" }, count), "");
  assert.equal(asked, 0);
  const started = Date.now();
  assert.equal(await generatedTitle({ ...titleInput, timeoutMs: 30 }, () => new Promise((resolve) => setTimeout(resolve, 400, "late"))), "");
  assert.ok(Date.now() - started < 300);
});

test("the answer waits for a title only for the grace time and learns a late one afterwards", async () => {
  const fallback = fallbackTitle(titleInput.userText);
  assert.deepEqual(await titleWithin(Promise.resolve("Trains to Bern"), fallback, 50), { title: "Trains to Bern", late: null });
  assert.deepEqual(await titleWithin(Promise.resolve(""), fallback, 50), { title: fallback, late: null });
  const started = Date.now();
  const slow = await titleWithin(new Promise<string>((resolve) => setTimeout(resolve, 200, "Trains to Bern")), fallback, 20);
  assert.ok(Date.now() - started < 150);
  assert.equal(slow.title, fallback);
  assert.equal(await slow.late, "Trains to Bern");
  const failed = await titleWithin(new Promise<string>((resolve) => setTimeout(resolve, 60, "")), fallback, 10);
  assert.equal(await failed.late, "");
  const same = await titleWithin(new Promise<string>((resolve) => setTimeout(resolve, 60, fallback)), fallback, 10);
  assert.equal(await same.late, "");
});
