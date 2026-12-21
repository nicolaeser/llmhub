import { resetGateway, setOverride } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import { recordedFilter, rowMatches } from "./support/recorded-where";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { applyGuardrails, withTrace } from "@/lib/gateway/access/gate";
import { blocksRunning } from "@/lib/gateway/request-logs/log-live";
import { writeRequestLog } from "@/lib/gateway/request-logs/request-log";
import { logFilterParams, logsHref, parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import { requestLogWhere } from "@/lib/gateway/request-logs/request-log-where";
import { defaultGuardrails, OutputScreen } from "@/lib/gateway/safety/guardrails";
import { policyLayer } from "@/lib/settings/enterprise";
import { testPolicies } from "@/lib/settings/guardrail-policies";
import { aggregateGuardrailStats, loadGuardrailStats } from "@/lib/settings/guardrail-stats";
import { piiPolicySchema } from "@/schemas/guardrails";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { Principal } from "@/types/gateway";
import type { GuardrailPolicy, PiiPolicy } from "@/types/guardrails";
import type { VirtualKeyView } from "@/types/keys";

let keySeq = 0;

function tracedPrincipal(pii: PiiPolicy, guardrails: GuardrailPolicy = defaultGuardrails()): Principal {
  const keyId = `flag_key_${(keySeq += 1)}`;
  setOverride({ keyId }, { pii, guardrails });
  const key: VirtualKeyView = {
    token_id: keyId,
    key_name: "sk-hub-flag",
    key_alias: "flag-test",
    user_id: "",
    team_id: "",
    org_id: "org_flag",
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
  };
  return withTrace(
    {
      actor: key.key_name,
      key,
      teamId: "",
      orgId: "org_flag",
      userId: "",
      memberId: "",
      models: [],
      routeLimits: {},
    },
    "/v1/chat/completions",
  );
}

function sessionOf(permissions: Permission[], orgId: string | null = null): AuthenticatedSession {
  return {
    error: false,
    sessionId: "sess-1",
    user: { id: "user-1", username: "ops", email: "ops@example.com", orgId } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

test("piiPolicySchema and policyLayer accept flag mode", () => {
  const parsed = piiPolicySchema.safeParse({
    enabled: true,
    mode: "flag",
    output: true,
    entities: ["EMAIL_ADDRESS"],
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.success ? parsed.data.mode : null, "flag");
  const normalized = policyLayer({
    pii: { enabled: true, mode: "flag", output: true, entities: ["EMAIL_ADDRESS"] },
    injection: null,
    secrets: null,
    rules: null,
  });
  assert.equal(normalized.pii?.mode, "flag");
});

test("applyGuardrails in PII flag mode records detections without mutating or blocking live prompt/response while keeping stored logs masked", async () => {
  resetGateway();
  const pii: PiiPolicy = {
    enabled: true,
    mode: "flag",
    output: true,
    entities: ["EMAIL_ADDRESS", "IP_ADDRESS"],
    detector: "patterns",
    failure: "patterns",
  };
  const caller = tracedPrincipal(pii);
  const requestIp = "2001:db8::1";
  const responseIp = "2001:db8::2";
  const prompt = {
    model: "gpt-4o",
    messages: [{ role: "user", content: `Reach ada@acme.com at ${requestIp} please` }],
  };

  const { body, output } = await applyGuardrails(structuredClone(prompt), caller);
  assert.deepEqual(body, prompt);
  assert.equal(caller.trace?.piiMode, "flag");
  assert.deepEqual([...(caller.trace?.piiInput ?? [])].sort(), ["EMAIL_ADDRESS", "IP_ADDRESS"]);
  assert.equal(JSON.stringify(caller.trace?.request).includes("ada@acme.com"), false);
  assert.equal(JSON.stringify(caller.trace?.request).includes(requestIp), false);
  assert.equal(output?.piiFlagOnly, true);

  const screen = new OutputScreen(output!, caller.trace);
  const replyText = `Contact grace@acme.com from ${responseIp}`;
  assert.equal(screen.text(replyText), replyText);
  assert.equal(screen.blocked, false);
  assert.deepEqual([...(caller.trace?.piiOutput ?? [])].sort(), ["EMAIL_ADDRESS", "IP_ADDRESS"]);

  await writeRequestLog({
    principal: caller,
    model: "gpt-4o",
    status: 200,
    outcome: "ok",
    latencyMs: 12,
    tag: "ada@acme.com",
    promptTokens: 10,
    completionTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.001,
    response: { choices: [{ message: { role: "assistant", content: replyText } }] },
    error: "failed for ada@acme.com",
  });

  const logCreate = recordedDb.called("RequestLog", "create").at(-1)?.data as Record<string, unknown>;
  const contentCreate = recordedDb.called("RequestLogContent", "create").at(-1)?.data as Record<string, unknown>;
  assert.equal(logCreate.piiMode, "flag");
  assert.deepEqual([...(logCreate.piiInput as string[])].sort(), ["EMAIL_ADDRESS", "IP_ADDRESS"]);
  assert.deepEqual([...(logCreate.piiOutput as string[])].sort(), ["EMAIL_ADDRESS", "IP_ADDRESS"]);
  assert.equal(String(logCreate.tag).includes("ada@acme.com"), false);
  assert.equal(String(logCreate.error).includes("ada@acme.com"), false);
  assert.equal(JSON.stringify(contentCreate.request).includes("ada@acme.com"), false);
  assert.equal(JSON.stringify(contentCreate.response).includes("grace@acme.com"), false);
  assert.equal(JSON.stringify(contentCreate.request).includes(requestIp), false);
  assert.equal(JSON.stringify(contentCreate.response).includes(responseIp), false);
});

test("testPolicies in PII flag mode reports entities without blocking or redacting text", async () => {
  const result = await runAsPrincipal(sessionOf(["settings:read"]), () =>
    testPolicies({
      text: "Send update to ada@acme.com",
      direction: "input",
      pii: {
        enabled: true,
        mode: "flag",
        output: true,
        entities: ["EMAIL_ADDRESS"],
        detector: "patterns",
        failure: "patterns",
      },
      guardrails: defaultGuardrails(),
    }),
  );
  assert.equal(result.blocked, false);
  assert.equal(result.blockedBy, null);
  assert.deepEqual(result.pii, ["EMAIL_ADDRESS"]);
  assert.equal(result.text, "Send update to ada@acme.com");

  const outputResult = await runAsPrincipal(sessionOf(["settings:read"]), () =>
    testPolicies({
      text: "Reply to grace@acme.com",
      direction: "output",
      pii: {
        enabled: true,
        mode: "flag",
        output: true,
        entities: ["EMAIL_ADDRESS"],
        detector: "patterns",
        failure: "patterns",
      },
      guardrails: defaultGuardrails(),
    }),
  );
  assert.equal(outputResult.blocked, false);
  assert.deepEqual(outputResult.pii, ["EMAIL_ADDRESS"]);
  assert.equal(outputResult.text, "Reply to grace@acme.com");
});

test("parseLogFilters, logFilterParams, blocksRunning, and requestLogWhere handle guardrail filters", async () => {
  const parsed = parseLogFilters({ guardrail: "flagged", guardrailHit: " rule:Codenames " });
  assert.equal(parsed.guardrail, "flagged");
  assert.equal(parsed.guardrailHit, "rule:Codenames");
  assert.equal(parseLogFilters({ guardrail: "invalid" }).guardrail, "");
  assert.equal(logFilterParams(parsed).guardrail, "flagged");
  assert.equal(logFilterParams(parsed).guardrailHit, "rule:Codenames");
  assert.equal(logsHref({ guardrail: "any", guardrailHit: "rule:test" }), "/logs?guardrail=any&guardrailHit=rule%3Atest");
  assert.equal(blocksRunning(parsed), true);
  assert.equal(blocksRunning(parseLogFilters({ guardrailHit: "rule:test" })), true);

  const base = {
    userId: "u1",
    keyId: "k1",
    orgId: "o1",
    model: "m1",
    requestedModel: "m1",
    status: 200,
    outcome: "ok",
    endpoint: "/v1/chat/completions",
    labels: [] as string[],
    sessionId: "",
    piiInput: [] as string[],
    piiOutput: [] as string[],
    guardInput: [] as string[],
    guardOutput: [] as string[],
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
  };

  const anyWhere = await recordedFilter("RequestLog", requestLogWhere(parseLogFilters({ guardrail: "any" }), {}));
  assert.equal(rowMatches(base, anyWhere), false);
  assert.equal(rowMatches({ ...base, outcome: "guardrail_blocked" }, anyWhere), true);
  assert.equal(rowMatches({ ...base, guardInput: ["rule:test"] }, anyWhere), true);
  assert.equal(rowMatches({ ...base, guardOutput: ["secret:SECRET"] }, anyWhere), true);

  const blockedWhere = await recordedFilter("RequestLog", requestLogWhere(parseLogFilters({ guardrail: "blocked" }), {}));
  assert.equal(rowMatches({ ...base, outcome: "guardrail_blocked", guardInput: ["rule:test"] }, blockedWhere), true);
  assert.equal(rowMatches({ ...base, outcome: "ok", guardInput: ["rule:test"] }, blockedWhere), false);

  const flaggedWhere = await recordedFilter("RequestLog", requestLogWhere(parseLogFilters({ guardrail: "flagged" }), {}));
  assert.equal(rowMatches({ ...base, outcome: "ok", guardInput: ["rule:test"] }, flaggedWhere), true);
  assert.equal(rowMatches({ ...base, outcome: "ok", guardOutput: ["secret:SECRET"] }, flaggedWhere), true);
  assert.equal(rowMatches({ ...base, outcome: "guardrail_blocked", guardInput: ["rule:test"] }, flaggedWhere), false);
  assert.equal(rowMatches(base, flaggedWhere), false);

  const hitWhere = await recordedFilter("RequestLog", requestLogWhere(parseLogFilters({ guardrailHit: "rule:test" }), {}));
  assert.equal(rowMatches({ ...base, guardInput: ["rule:test"] }, hitWhere), true);
  assert.equal(rowMatches({ ...base, guardOutput: ["rule:test"] }, hitWhere), true);
  assert.equal(rowMatches({ ...base, guardInput: ["rule:other"] }, hitWhere), false);
});

test("aggregateGuardrailStats counts totals, rules, PII entities, and top models", () => {
  const stats = aggregateGuardrailStats(
    [
      {
        model: "gpt-4o",
        outcome: "guardrail_blocked",
        piiMode: "flag",
        piiInput: ["EMAIL_ADDRESS"],
        piiOutput: [],
        guardInput: ["rule:Codenames", "injection:prompt_leak"],
        guardOutput: [],
      },
      {
        model: "gpt-4o",
        outcome: "ok",
        piiMode: "flag",
        piiInput: ["EMAIL_ADDRESS"],
        piiOutput: ["EMAIL_ADDRESS", "PHONE_NUMBER"],
        guardInput: ["rule:Codenames"],
        guardOutput: ["secret:SECRET"],
      },
      {
        model: "claude-sonnet",
        outcome: "pii_blocked",
        piiMode: "block",
        piiInput: ["CREDIT_CARD"],
        piiOutput: [],
        guardInput: [],
        guardOutput: [],
      },
      {
        model: "clean-model",
        outcome: "ok",
        piiMode: "mask",
        piiInput: [],
        piiOutput: [],
        guardInput: [],
        guardOutput: [],
      },
    ],
    14,
    true,
  );

  assert.equal(stats.days, 14);
  assert.equal(stats.truncated, true);
  assert.deepEqual(stats.totals, {
    evaluatedWithHits: 3,
    blocked: 2,
    guardrailBlocked: 1,
    piiBlocked: 1,
    flaggedOnly: 1,
  });
  assert.deepEqual(stats.byRule[0], {
    hit: "rule:Codenames",
    kind: "rule",
    name: "Codenames",
    total: 2,
    blocked: 1,
    flagged: 1,
    inputHits: 2,
    outputHits: 0,
  });
  assert.equal(stats.byRule.find((row) => row.hit === "injection:prompt_leak")?.kind, "injection");
  assert.equal(stats.byRule.find((row) => row.hit === "secret:SECRET")?.kind, "secret");
  assert.deepEqual(stats.byPii[0], {
    entity: "EMAIL_ADDRESS",
    total: 2,
    blocked: 0,
    flaggedOrMasked: 2,
    inputHits: 2,
    outputHits: 1,
  });
  assert.deepEqual(
    stats.byPii.find((row) => row.entity === "CREDIT_CARD"),
    {
      entity: "CREDIT_CARD",
      total: 1,
      blocked: 1,
      flaggedOrMasked: 0,
      inputHits: 1,
      outputHits: 0,
    },
  );
  assert.deepEqual(stats.byModel, [
    { model: "gpt-4o", total: 2, blocked: 1, flagged: 1 },
    { model: "claude-sonnet", total: 1, blocked: 1, flagged: 0 },
  ]);
});

test("loadGuardrailStats enforces permissions before DB access and scopes queries by spendScope", async () => {
  for (const granted of [[], ["settings:read"], ["spend:read"]] as Permission[][]) {
    recordedDb.reset();
    await assert.rejects(
      runAsPrincipal(sessionOf(granted), () => loadGuardrailStats(7)),
      /FORBIDDEN/,
    );
    assert.equal(recordedDb.called("RequestLog").length, 0);
  }

  recordedDb.reset({
    RequestLog: {
      all: () => [
        {
          model: "gpt-4o",
          outcome: "guardrail_blocked",
          piiMode: "flag",
          piiInput: [],
          piiOutput: [],
          guardInput: ["rule:Internal"],
          guardOutput: [],
        },
      ],
    },
  });
  const scoped = await runAsPrincipal(sessionOf(["settings:read", "spend:read"], "org-co"), () => loadGuardrailStats(30));
  assert.equal(scoped.days, 30);
  assert.equal(scoped.totals.guardrailBlocked, 1);
  const call = recordedDb.called("RequestLog", "all").at(-1);
  assert.ok(call);
  assert.equal(
    rowMatches(
      {
        orgId: "org-co",
        userId: "user-1",
        endpoint: "/v1/chat/completions",
        outcome: "guardrail_blocked",
        guardInput: ["rule:Internal"],
        guardOutput: [],
        piiInput: [],
        piiOutput: [],
        createdAt: new Date(),
      },
      call.where,
    ),
    true,
  );
  assert.equal(
    rowMatches(
      {
        orgId: "org-other",
        userId: "user-1",
        endpoint: "/v1/chat/completions",
        outcome: "guardrail_blocked",
        guardInput: ["rule:Internal"],
        guardOutput: [],
        piiInput: [],
        piiOutput: [],
        createdAt: new Date(),
      },
      call.where,
    ),
    false,
  );
  assert.equal(
    rowMatches(
      {
        orgId: "org-co",
        userId: "other-user",
        endpoint: "/v1/chat/completions",
        outcome: "guardrail_blocked",
        guardInput: ["rule:Internal"],
        guardOutput: [],
        piiInput: [],
        piiOutput: [],
        createdAt: new Date(),
      },
      call.where,
    ),
    false,
  );
});
