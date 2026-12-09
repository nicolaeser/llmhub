import { contentSizeBytes } from "@/lib/gateway/request-logs/content-size";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { GateError } from "@/lib/gateway/errors";
import type { Principal, RequestTrace } from "@/types/gateway";
import type { VirtualKeyView } from "@/types/keys";
import type { Deployment } from "@/types/routing";
import type { PiiPolicy } from "@/types/guardrails";
import type * as Billing from "@/lib/gateway/billing/billing";
import { recordedDb, type DbCall } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";

type Row = Record<string, unknown>;

const calls = recordedDb.calls;
const tables = new Map<string, Map<string, Row>>();
const rollupFailures: Error[] = [];
let enterprise: Row = {};

function table(model: string): Map<string, Row> {
  const rows = tables.get(model) ?? new Map<string, Row>();
  tables.set(model, rows);
  return rows;
}

function rowsWhere(model: string, call: DbCall): Row[] {
  return [...table(model).values()].filter((row) => matchesWhere(row, call.where));
}

const firstWhere = (model: string) => (call: DbCall) => rowsWhere(model, call)[0] ?? null;

recordedDb.base = {
  Setting: {
    first: (call) => (matchesWhere({ key: "enterprise" }, call.where) ? { key: "enterprise", value: JSON.stringify(enterprise) } : null),
  },
  Member: { first: firstWhere("Member") },
  User: { first: firstWhere("User") },
  VirtualKey: { first: firstWhere("VirtualKey") },
  PolicyOverride: { all: (call) => rowsWhere("PolicyOverride", call) },
  LogAttachment: { createAndCount: (call) => (call.data as Row[]).length },
  RequestLogContent: { create: (call) => ({ createdAt: new Date(), ...(call.data as Row) }) },
  UsageDaily: {
    add: () => {
      const failure = rollupFailures.shift();
      if (failure) throw failure;
    },
  },
};
delete process.env.REDIS_URL;

beforeEach(() => {
  recordedDb.reset();
  tables.clear();
  rollupFailures.length = 0;
  enterprise = {};
});

function keyView(over: Partial<VirtualKeyView> = {}): VirtualKeyView {
  return {
    token_id: "key_1",
    key_name: "sk-hub-abcde",
    key_alias: "billing",
    user_id: "",
    team_id: "",
    org_id: "",
    project_id: "",
    member_id: "",
    models: [],
    templates: [],
    max_budget: 0,
    spend: 0,
    rpm_limit: 0,
    tpm_limit: 0,
    max_request_cost: 0,
    budget_duration: "",
    expires: "",
    allowed_ips: [],
    allowed_endpoints: [],
    access_windows: [],
    access_time_zone: "UTC",
    blocked: false,
    paused: false,
    paused_until: "",
    log_content: true,
    account_ids: [],
    mcp_server_ids: [],
    knowledge_store_ids: [],
    kind: "api",
    created_at: "",
    ...over,
  };
}

function principal(over: Partial<Principal> = {}): Principal {
  return {
    actor: "sk-hub-abcde",
    teamId: "",
    orgId: "",
    userId: "",
    memberId: "",
    models: [],
    routeLimits: {},
    ...over,
  };
}

function trace(over: Partial<RequestTrace> = {}): RequestTrace {
  return {
    endpoint: "/v1/chat/completions",
    piiMode: "",
    piiInput: new Set(),
    piiOutput: new Set(),
    guardInput: new Set(),
    guardOutput: new Set(),
    guardBlocked: false,
    ...over,
  };
}

const deployment: Deployment = {
  id: "dep_1",
  kind: "openai",
  base_url: "https://upstream.example.invalid/v1",
  model: "gpt-4o-2024-08-06",
  weight: 1,
  cost_input_per_1k: 1,
  cost_output_per_1k: 2,
  provider_id: "",
};

const policy = (over: Partial<PiiPolicy>): PiiPolicy => ({
  enabled: true,
  mode: "mask",
  output: true,
  entities: ["EMAIL_ADDRESS"],
  detector: "patterns",
  failure: "patterns",
  ...over,
});

type StoredContent = { request?: unknown; response?: unknown; truncated: boolean; sizeBytes: number };
type StoredLog = Row & { content?: StoredContent };

function storedLog(): StoredLog {
  const writes = recordedDb.called("RequestLog", "create");
  assert.equal(writes.length, 1);
  const contents = recordedDb.called("RequestLogContent", "create").map((call) => {
    const { logId, ...content } = call.data as Row;
    assert.equal(logId, "row-1");
    return content as StoredContent;
  });
  assert.ok(contents.length <= 1);
  return { ...(writes[0].data as Row), ...(contents[0] ? { content: contents[0] } : {}) };
}

async function logFor(who: Principal): Promise<StoredLog> {
  const { writeRequestLog } = await import("@/lib/gateway/request-logs/request-log");
  calls.length = 0;
  await writeRequestLog({
    principal: who,
    model: "gpt",
    deployment,
    status: 200,
    outcome: "ok",
    latencyMs: 5,
    tag: "",
    promptTokens: 1,
    completionTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0,
    request: { messages: [{ role: "user", content: "write to ada@acme.com" }] },
    response: { choices: [{ message: { role: "assistant", content: "sent to ada@acme.com" } }] },
  });
  return storedLog();
}

function rejectsWith(status: number, code: string, message?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof GateError, String(err));
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    if (message !== undefined) assert.equal(err.message, message);
    return true;
  };
}

test("recordUsage hands every request to the request log with tokens, cost, and content", async () => {
  const { recordUsage } = await import("@/lib/gateway/billing/billing");
  const request = { model: "gpt", messages: [{ role: "user", content: "hello" }] };
  const response = { choices: [{ message: { role: "assistant", content: "hi there" } }] };
  const cost = await recordUsage({
    principal: principal({ key: keyView({ project_id: "proj_1" }), teamId: "team_1", orgId: "org_1" }),
    model: "gpt",
    deployment,
    usage: { prompt_tokens: 1000, completion_tokens: 500, cache_read_input_tokens: 200, cache_creation_input_tokens: 100 },
    status: 502,
    outcome: "upstream_error",
    latencyMs: 40,
    stream: true,
    request,
    response,
    error: new Error("upstream said no"),
  });

  const log = storedLog();
  assert.ok(cost > 0);
  assert.equal(log.cost, String(cost));
  assert.equal(log.promptTokens, 1000);
  assert.equal(log.completionTokens, 500);
  assert.equal(log.cacheReadTokens, 200);
  assert.equal(log.cacheWriteTokens, 100);
  assert.equal(log.stream, true);
  assert.equal(log.status, 502);
  assert.equal(log.outcome, "upstream_error");
  assert.equal(log.error, "upstream said no");
  assert.deepEqual(log.content, { request, response, truncated: false, sizeBytes: contentSizeBytes(request, response) });
});

function transactionTimeout(): Error {
  return Object.assign(new Error("Transaction timed out"), { code: "RUNTIME.TRANSACTION_TIMEOUT" });
}

function uniqueViolation(): Error {
  return Object.assign(new Error("duplicate key value violates unique constraint"), { sqlState: "23505" });
}

function meteringCall(): Parameters<typeof Billing.recordUsage>[0] {
  return {
    principal: principal({ key: keyView(), teamId: "team_1", orgId: "org_1" }),
    model: "gpt",
    deployment,
    usage: { prompt_tokens: 1000, completion_tokens: 500 },
    status: 200,
    outcome: "ok",
    latencyMs: 40,
  };
}

function usageUpserts(): number {
  return recordedDb.called("UsageDaily", "add").length;
}

test("a metering transaction that expired under load is retried and books the request once", async () => {
  const { recordUsage } = await import("@/lib/gateway/billing/billing");
  rollupFailures.push(transactionTimeout());
  const cost = await recordUsage(meteringCall());
  assert.ok(cost > 0);
  assert.equal(usageUpserts(), 2);
  assert.equal(storedLog().status, 200);
  const [options] = recordedDb.transactions as { timeout: number }[];
  assert.ok(options!.timeout > 5_000);
});

test("metering gives up after repeated expiries and never retries other failures", async () => {
  const { recordUsage } = await import("@/lib/gateway/billing/billing");
  for (let i = 0; i < 5; i++) rollupFailures.push(transactionTimeout());
  await assert.rejects(recordUsage(meteringCall()), { code: "RUNTIME.TRANSACTION_TIMEOUT" });
  assert.equal(usageUpserts(), 3);
  calls.length = 0;
  rollupFailures.length = 0;
  rollupFailures.push(uniqueViolation());
  await assert.rejects(recordUsage(meteringCall()), { sqlState: "23505" });
  assert.equal(usageUpserts(), 1);
  assert.equal(recordedDb.called("RequestLog").length, 0);
});

test("requestLog.create stores tenancy, routing, PII markers, and nested content", async () => {
  table("Member").set("mem_9", { id: "mem_9", logContent: true });
  const scanned = { messages: [{ role: "user", content: "mail [EMAIL_ADDRESS]" }] };
  const log = await logFor(
    principal({
      key: keyView({ token_id: "key_9", project_id: "proj_9" }),
      teamId: "team_9",
      orgId: "org_9",
      memberId: "mem_9",
      trace: trace({ request: scanned, piiMode: "mask", piiInput: new Set(["EMAIL_ADDRESS"]) }),
    }),
  );

  assert.equal(log.keyId, "key_9");
  assert.equal(log.orgId, "org_9");
  assert.equal(log.teamId, "team_9");
  assert.equal(log.projectId, "proj_9");
  assert.equal(log.memberId, "mem_9");
  assert.equal(log.endpoint, "/v1/chat/completions");
  assert.equal(log.deploymentId, "dep_1");
  assert.equal(log.provider, "openai");
  assert.equal(log.upstreamModel, "gpt-4o-2024-08-06");
  assert.equal(log.piiMode, "mask");
  assert.deepEqual(log.piiInput, ["EMAIL_ADDRESS"]);
  assert.deepEqual(log.piiOutput, ["EMAIL_ADDRESS"]);
  assert.equal(log.contentSkip, "");
  assert.deepEqual(log.content, {
    sizeBytes: contentSizeBytes(scanned, { choices: [{ message: { role: "assistant", content: "sent to [EMAIL_ADDRESS]" } }] }),
    request: scanned,
    response: { choices: [{ message: { role: "assistant", content: "sent to [EMAIL_ADDRESS]" } }] },
    truncated: false,
  });
});

test("requestLog.create stores the session, agent, and account of the request", async () => {
  const { writeRequestLog } = await import("@/lib/gateway/request-logs/request-log");
  calls.length = 0;
  await writeRequestLog({
    principal: principal({ client: { session: "claude-code-run-1", agent: "claude_code" } }),
    model: "gpt",
    deployment: { ...deployment, kind: "claude", provider_id: "acct_a" },
    status: 200,
    outcome: "ok",
    latencyMs: 5,
    tag: "",
    labels: [{ key: "cost_center", value: "4711" }],
    promptTokens: 1,
    completionTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0,
  });
  const log = storedLog();
  assert.equal(log.sessionId, "claude-code-run-1");
  assert.equal(log.agent, "claude_code");
  assert.equal(log.providerId, "acct_a");
  assert.deepEqual(log.labels, ["cost_center:4711"]);

  const plain = await logFor(principal());
  assert.equal(plain.sessionId, "");
  assert.equal(plain.agent, "");
  assert.equal(plain.providerId, "");
});

test("content logging honours the gateway, key, member, and user switches", async () => {
  table("Member").set("mem_off", { id: "mem_off", logContent: false });
  table("User").set("user_off", { id: "user_off", logContent: false });
  table("User").set("user_on", { id: "user_on", logContent: true });

  const allowed = await logFor(principal({ userId: "user_on" }));
  assert.equal(allowed.contentSkip, "");
  assert.ok(allowed.content?.request);
  assert.ok(allowed.content?.response);

  const skipped = async (who: Principal) => {
    const log = await logFor(who);
    assert.equal(log.content, undefined);
    assert.equal(log.promptTokens, 1);
    return log.contentSkip;
  };
  assert.equal(await skipped(principal({ key: keyView({ log_content: false }) })), "key");
  assert.equal(await skipped(principal({ key: keyView(), memberId: "mem_off" })), "member");
  assert.equal(await skipped(principal({ userId: "user_off" })), "user");
  enterprise = { log_content: false };
  assert.equal(await skipped(principal({ userId: "user_on" })), "gateway");
  assert.equal(await skipped(principal({ key: keyView() })), "gateway");
});

test("stored log content is masked with the effective PII policy, including overrides", async () => {
  const masked = (log: StoredLog) => JSON.stringify(log.content);
  enterprise = { pii: { enabled: false } };
  table("PolicyOverride").set("proj_pii", { projectId: "proj_pii", pii: policy({}) });
  table("PolicyOverride").set("org_pii", { orgId: "org_pii", pii: policy({}) });
  table("PolicyOverride").set("key_pii", { keyId: "key_pii", pii: policy({}) });
  table("PolicyOverride").set("key_off", { keyId: "key_off", pii: policy({ enabled: false }) });

  const plain = masked(await logFor(principal({ orgId: "org_plain" })));
  assert.ok(plain.includes("ada@acme.com"));

  for (const who of [
    principal({ key: keyView({ project_id: "proj_pii" }), orgId: "org_plain" }),
    principal({ orgId: "org_pii" }),
    principal({ key: keyView({ token_id: "key_pii" }) }),
  ]) {
    const content = masked(await logFor(who));
    assert.equal(content.includes("ada@acme.com"), false, content);
    assert.ok(content.includes("[EMAIL_ADDRESS]"), content);
  }

  enterprise = {};
  const keyOff = masked(await logFor(principal({ key: keyView({ token_id: "key_off" }), orgId: "org_pii" })));
  assert.ok(keyOff.includes("ada@acme.com"));
});

test("inline images are stored once as attachments and replaced by a reference unless attachment storage is off", async () => {
  const { writeRequestLog } = await import("@/lib/gateway/request-logs/request-log");
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 7)]);
  const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
  const write = async (who: Principal) => {
    calls.length = 0;
    await writeRequestLog({
      principal: who,
      model: "gpt",
      deployment,
      status: 200,
      outcome: "ok",
      latencyMs: 5,
      tag: "",
      promptTokens: 1,
      completionTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0,
      request: {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is this?" },
              { type: "image_url", image_url: { url: dataUrl } },
              { type: "image_url", image_url: { url: dataUrl } },
            ],
          },
        ],
      },
      response: { choices: [{ message: { role: "assistant", content: "a picture" } }] },
    });
    return storedLog();
  };

  const log = await write(principal({ key: keyView() }));
  const [stored] = recordedDb.called("LogAttachment", "createAndCount");
  const rows = stored?.data as { id: string; contentType: string; bytes: number }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.contentType, "image/png");
  assert.equal(rows[0]?.bytes, png.byteLength);
  const content = log.content!;
  assert.deepEqual(
    recordedDb.called("RequestLogAttachment", "createAndCount").flatMap((call) => (call.data as Row[]).map((row) => row.attachmentId)),
    [rows[0]?.id],
  );
  const text = JSON.stringify(content.request);
  assert.equal(text.includes(png.toString("base64").slice(0, 40)), false);
  assert.ok(text.includes(`llmhub-attachment:${rows[0]?.id};image/png`));
  assert.ok(content.sizeBytes >= png.byteLength);

  enterprise = { log_attachments: false };
  const masked = await write(principal({ key: keyView() }));
  assert.deepEqual(recordedDb.called("LogAttachment", "createAndCount"), []);
  assert.deepEqual(recordedDb.called("RequestLogAttachment"), []);
  const maskedContent = masked.content!;
  assert.equal(JSON.stringify(maskedContent.request).includes("llmhub-attachment:"), false);

  enterprise = {};
  const off = await write(principal({ key: keyView({ log_content: false }) }));
  assert.equal(off.content, undefined);
  assert.deepEqual(recordedDb.called("LogAttachment"), []);
});

test("restore mode records which placeholders went out and where the reply used them, never the values", async () => {
  const { writeRequestLog } = await import("@/lib/gateway/request-logs/request-log");
  const { PiiVault, bindPiiVault } = await import("@/lib/gateway/safety/pii-vault");
  const write = async (who: Principal, response: unknown) => {
    calls.length = 0;
    await writeRequestLog({
      principal: who,
      model: "gpt",
      deployment,
      status: 200,
      outcome: "ok",
      latencyMs: 5,
      tag: "",
      promptTokens: 1,
      completionTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: 0,
      response,
    });
    return storedLog();
  };
  const restoring = (logContent: boolean) => {
    const traced = trace({
      piiMode: "restore",
      piiInput: new Set(["EMAIL_ADDRESS", "IP_ADDRESS"]),
      request: { messages: [{ role: "user", content: "mail [EMAIL_ADDRESS_1] from [IP_ADDRESS_1]" }] },
    });
    const vault = new PiiVault();
    vault.placeholder("EMAIL_ADDRESS", "ada@acme.com");
    vault.placeholder("IP_ADDRESS", "203.0.113.9");
    bindPiiVault(traced, vault);
    return principal({ key: keyView({ log_content: logContent }), trace: traced });
  };
  const reply = {
    choices: [
      {
        message: {
          role: "assistant",
          content: "Mailing [EMAIL_ADDRESS_1]",
          tool_calls: [{ id: "t1", type: "function", function: { name: "ping", arguments: '{"host":"[IP_ADDRESS_1]"}' } }],
        },
      },
    ],
  };
  const summary = { placeholders: ["[EMAIL_ADDRESS_1]", "[IP_ADDRESS_1]"], text: ["[EMAIL_ADDRESS_1]"], tools: ["[IP_ADDRESS_1]"] };

  const logged = await write(restoring(true), reply);
  assert.deepEqual(logged.piiRestore, summary);
  assert.equal(logged.piiMode, "restore");
  const stored = JSON.stringify(logged);
  assert.equal(stored.includes("ada@acme.com"), false);
  assert.equal(stored.includes("203.0.113.9"), false);
  assert.ok(stored.includes("[IP_ADDRESS_1]"));

  const withoutContent = await write(restoring(false), reply);
  assert.equal(withoutContent.content, undefined);
  assert.deepEqual(withoutContent.piiRestore, summary);

  const masked = await write(principal({ trace: trace({ piiMode: "mask" }) }), reply);
  assert.equal("piiRestore" in masked, false);
});

test("assertBudget is async and resolves to the remaining budget", async () => {
  const { assertBudget } = await import("@/lib/gateway/billing/billing");
  table("VirtualKey").set("key_1", { id: "key_1", spend: 4, maxBudget: 10, budgetDuration: "", spendResetAt: null, createdAt: new Date() });
  const pending = assertBudget(principal({ key: keyView() }));
  assert.ok(pending instanceof Promise);
  assert.deepEqual(await pending, { cap: { limit: 6, budget: "key" }, ceilings: [] });

  table("VirtualKey").set("key_1", { id: "key_1", spend: 10, maxBudget: 10, budgetDuration: "", spendResetAt: null, createdAt: new Date() });
  await assert.rejects(assertBudget(principal({ key: keyView() })), rejectsWith(429, "budget_exceeded", "key budget exceeded"));
});

test("assertRate counts in the shared rate window that recorded usage also feeds", async () => {
  const { assertRate } = await import("@/lib/gateway/billing/billing");
  const { incrementRateWindow, resetRateLimitMemory } = await import("@/lib/rate-limit/shared");
  resetRateLimitMemory();
  const limited = principal({ key: keyView({ token_id: "key_rpm", rpm_limit: 2 }) });
  await assertRate(limited);
  await assertRate(limited);
  await assert.rejects(assertRate(limited), rejectsWith(429, "rate_limit_exceeded", "rpm exceeded"));
  assert.equal((await incrementRateWindow("key_rpm", 0, 0)).rpm, 3);

  resetRateLimitMemory();
  await assertRate(limited);

  await incrementRateWindow("key_tpm", 0, 100);
  await assert.rejects(
    assertRate(principal({ key: keyView({ token_id: "key_tpm", tpm_limit: 100 }) })),
    rejectsWith(429, "rate_limit_exceeded", "tpm exceeded"),
  );
});
