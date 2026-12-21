import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { serializeUsage } from "@/lib/management/serialize";
import {
  aggregateCostExplorer,
  EXPLORER_LOG_ROW_CAP,
  EXPLORER_OTHER_ID,
  loadCostExplorer,
  type ExplorerRecord,
} from "@/lib/usage/explorer";
import {
  DEFAULT_EXPLORER_QUERY,
  explorerQueryFromSearch,
  explorerQueryParams,
} from "@/lib/usage/usage-query";
import { budgetUpdateSchema, usageQuerySchema } from "@/schemas/management";
import { conditionOn, equalities } from "./support/recorded-conditions";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { UsageSource } from "@/types/management";

function principal(permissions: Permission[], orgId: string | null = null): AuthenticatedSession {
  return {
    error: false,
    sessionId: "s1",
    user: { id: "u-self", username: "analyst", email: "analyst@example.com", orgId } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

function makeRecord(overrides: Partial<ExplorerRecord> = {}): ExplorerRecord {
  return {
    day: "2026-10-10",
    keyId: "k1",
    teamId: "t1",
    orgId: "o1",
    projectId: "p1",
    memberId: "m1",
    userId: "u1",
    model: "gpt-4o",
    requests: 1,
    errors: 0,
    rateLimited: 0,
    latencyMs: 100,
    promptTokens: 100,
    completionTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 1,
    cacheSavings: 0,
    ...overrides,
  };
}

const rollupRows = [
  {
    day: "2026-10-10",
    orgId: "o1",
    teamId: "t1",
    projectId: "p1",
    memberId: "m1",
    keyId: "k1",
    userId: "u1",
    model: "gpt-4o",
    requests: 10,
    errors: 1,
    rateLimited: 0,
    latencyMs: 2000,
    promptTokens: 1000,
    completionTokens: 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
    cost: "6.0000000000",
    cacheSavings: "0.8000000000",
    purchaseCost: "4.0000000000",
  },
  {
    day: "2026-10-10",
    orgId: "o1",
    teamId: "t1",
    projectId: "p1",
    memberId: "m1",
    keyId: "k2",
    userId: "u1",
    model: "claude-sonnet",
    requests: 4,
    errors: 3,
    rateLimited: 0,
    latencyMs: 1200,
    promptTokens: 400,
    completionTokens: 100,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
    cost: "2.0000000000",
    cacheSavings: "0.2000000000",
    purchaseCost: "1.5000000000",
  },
  {
    day: "2026-10-11",
    orgId: "o2",
    teamId: "t2",
    projectId: "p2",
    memberId: "m2",
    keyId: "k3",
    userId: "u2",
    model: "gpt-4o",
    requests: 20,
    errors: 0,
    rateLimited: 0,
    latencyMs: 3000,
    promptTokens: 3000,
    completionTokens: 2000,
    cacheReadTokens: 500,
    cacheWriteTokens: 0,
    cost: "4.0000000000",
    cacheSavings: "1.5000000000",
    purchaseCost: "3.0000000000",
  },
];

const labelRollupRows = [
  {
    ...rollupRows[0]!,
    label: "env",
    value: "prod",
    requests: 7,
    errors: 1,
    promptTokens: 700,
    completionTokens: 350,
    cost: "4.5000000000",
    cacheSavings: "0.6000000000",
  },
  {
    ...rollupRows[1]!,
    label: "env",
    value: "dev",
    requests: 4,
    errors: 3,
    promptTokens: 400,
    completionTokens: 100,
    cost: "2.0000000000",
    cacheSavings: "0.2000000000",
  },
  {
    ...rollupRows[2]!,
    label: "env",
    value: "prod",
    requests: 20,
    errors: 0,
    promptTokens: 3000,
    completionTokens: 2000,
    cost: "4.0000000000",
    cacheSavings: "1.5000000000",
  },
];

const entityHandlers = {
  Organization: {
    all: () => [
      { id: "o1", alias: "Acme" },
      { id: "o2", alias: "Globex" },
    ],
    first: () => ({ labelKeys: ["cost_center"] }),
  },
  Team: {
    all: () => [
      { id: "t1", alias: "Platform" },
      { id: "t2", alias: "Research" },
    ],
  },
  Project: {
    all: () => [
      { id: "p1", alias: "Gateway" },
      { id: "p2", alias: "Assistant" },
    ],
  },
  Member: {
    all: () => [
      { id: "m1", name: "Ada" },
      { id: "m2", name: "Grace" },
    ],
  },
  VirtualKey: {
    all: () => [
      { id: "k1", keyAlias: "Prod Key", prefix: "sk-hub-1" },
      { id: "k2", keyAlias: "", prefix: "sk-hub-2" },
      { id: "k3", keyAlias: "Batch Key", prefix: "sk-hub-3" },
    ],
  },
  User: {
    all: () => [
      { id: "u1", username: "ops" },
      { id: "u2", username: "dev" },
    ],
  },
  ProviderConnection: {
    all: () => [
      { id: "prov1", name: "OpenAI EU", kind: "openai" },
      { id: "prov2", name: "Anthropic Direct", kind: "anthropic" },
    ],
  },
  Setting: {
    first: () => ({ value: JSON.stringify({ label_keys: ["env"] }) }),
  },
};

test("aggregateCostExplorer handles primary grouping, top-6 + other daily series, and metric sorting", () => {
  const models = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8"];
  const records: ExplorerRecord[] = models.map((model, index) =>
    makeRecord({
      day: index % 2 === 0 ? "2026-10-10" : "2026-10-11",
      model,
      cost: (index + 1) * 2,
      requests: (8 - index) * 10,
      promptTokens: index === 2 ? 9000 : 100,
      completionTokens: 50,
      errors: index === 1 ? 12 : 1,
      cacheSavings: index === 0 ? 5 : 0.1,
    }),
  );
  const days = ["2026-10-10", "2026-10-11"];

  const byCost = aggregateCostExplorer(records, { groupBy: "model", breakdownBy: null, metric: "cost", days });
  assert.equal(byCost.rows.length, 8);
  assert.equal(byCost.rows[0]?.id, "m8");
  assert.equal(byCost.rows[7]?.id, "m1");
  assert.equal(byCost.seriesMode, "daily");
  assert.equal(byCost.seriesKeys.length, 7);
  assert.equal(byCost.seriesKeys[6]?.id, EXPLORER_OTHER_ID);
  assert.equal(byCost.series.length, 2);
  assert.equal(byCost.series[0]?.values[EXPLORER_OTHER_ID], 2);
  assert.equal(byCost.series[1]?.values[EXPLORER_OTHER_ID], 4);
  const shareSum = byCost.rows.reduce((sum, row) => sum + row.share, 0);
  assert.ok(Math.abs(shareSum - 1) < 1e-9);

  const byRequests = aggregateCostExplorer(records, { groupBy: "model", breakdownBy: null, metric: "requests", days });
  assert.equal(byRequests.rows[0]?.id, "m1");
  assert.equal(byRequests.rows[0]?.requests, 80);

  const byTokens = aggregateCostExplorer(records, { groupBy: "model", breakdownBy: null, metric: "tokens", days });
  assert.equal(byTokens.rows[0]?.id, "m3");
  assert.equal(byTokens.rows[0]?.tokens, 9050);

  const byErrors = aggregateCostExplorer(records, { groupBy: "model", breakdownBy: null, metric: "errors", days });
  assert.equal(byErrors.rows[0]?.id, "m2");
  assert.equal(byErrors.rows[0]?.errors, 12);

  const bySavings = aggregateCostExplorer(records, {
    groupBy: "model",
    breakdownBy: null,
    metric: "cacheSavings",
    days,
  });
  assert.equal(bySavings.rows[0]?.id, "m1");
  assert.equal(bySavings.rows[0]?.cacheSavings, 5);
});

test("loadCostExplorer supports team × model and org × key breakdowns with resolved names", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  recordedDb.reset({
    ...entityHandlers,
    UsageDaily: { all: () => rollupRows },
    UsageLabelDaily: { groupBy: () => [{ label: "env", rows: 2 }] },
  });

  const teamModel = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    loadCostExplorer({ days: 7, groupBy: "team", breakdownBy: "model", metric: "cost" }),
  );
  assert.equal(teamModel.source, "rollup");
  assert.equal(teamModel.truncated, false);
  assert.equal(teamModel.seriesMode, "breakdown");
  assert.deepEqual(
    teamModel.rows.map((row) => [row.id, row.label, row.cost]),
    [
      ["t1", "Platform", 8],
      ["t2", "Research", 4],
    ],
  );
  assert.deepEqual(
    teamModel.rows[0]?.children?.map((child) => [child.id, child.cost, child.share]),
    [
      ["gpt-4o", 6, 0.75],
      ["claude-sonnet", 2, 0.25],
    ],
  );
  assert.deepEqual(teamModel.totals, {
    cost: 12,
    requests: 34,
    errors: 4,
    tokens: 7000,
    cacheSavings: 2.5,
  });

  recordedDb.reset({
    ...entityHandlers,
    UsageDaily: { all: () => rollupRows },
    UsageLabelDaily: { groupBy: () => [] },
  });
  const orgKey = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    loadCostExplorer({ days: 7, groupBy: "org", breakdownBy: "key", metric: "cost" }),
  );
  assert.deepEqual(
    orgKey.rows.map((row) => [row.id, row.label, row.children?.map((c) => [c.id, c.label])]),
    [
      [
        "o1",
        "Acme",
        [
          ["k1", "Prod Key"],
          ["k2", "sk-hub-2"],
        ],
      ],
      ["o2", "Globex", [["k3", "Batch Key"]]],
    ],
  );
});

test("loadCostExplorer supports label:env × model breakdown including unlabeled remainder", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  recordedDb.reset({
    ...entityHandlers,
    UsageDaily: { all: () => rollupRows },
    UsageLabelDaily: {
      all: () => labelRollupRows,
      groupBy: () => [{ label: "env", rows: 3 }],
    },
  });

  const result = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    loadCostExplorer({ days: 7, groupBy: "label:env", breakdownBy: "model", metric: "cost" }),
  );
  assert.equal(result.source, "rollup");
  assert.equal(result.groupBy, "label:env");
  assert.equal(result.breakdownBy, "model");
  assert.deepEqual(
    result.rows.map((row) => [row.id, Number(row.cost.toFixed(6)), row.requests]),
    [
      ["prod", 8.5, 27],
      ["dev", 2, 4],
      ["", 1.5, 3],
    ],
  );
  assert.equal(Number(result.totals.cost.toFixed(6)), 12);
  assert.equal(result.totals.requests, 34);
  assert.deepEqual(
    result.rows[0]?.children?.map((child) => [child.id, Number(child.cost.toFixed(6))]),
    [["gpt-4o", 8.5]],
  );
  assert.deepEqual(result.labelKeys, ["env"]);
});

test("loadCostExplorer switches to RequestLog for provider × model, resolves provider names, and flags truncation", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  const now = new Date();
  const logRows = [
    {
      createdAt: now,
      keyId: "k1",
      userId: "u1",
      teamId: "t1",
      orgId: "o1",
      projectId: "p1",
      memberId: "m1",
      model: "gpt-4o",
      endpoint: "/v1/chat/completions",
      provider: "openai",
      providerId: "prov1",
      agent: "claude-code",
      labels: ["env:prod", "cost_center:4711"],
      status: 200,
      promptTokens: 500,
      completionTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      cost: "5.5000000000",
    },
    {
      createdAt: now,
      keyId: "k1",
      userId: "u1",
      teamId: "t1",
      orgId: "o1",
      projectId: "p1",
      memberId: "m1",
      model: "gpt-4o-mini",
      endpoint: "/v1/chat/completions",
      provider: "openai",
      providerId: "prov1",
      agent: "codex",
      labels: ["env:dev"],
      status: 499,
      promptTokens: 50,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: "0.5000000000",
    },
    {
      createdAt: now,
      keyId: "k2",
      userId: "u1",
      teamId: "t1",
      orgId: "o1",
      projectId: "p1",
      memberId: "m1",
      model: "claude-sonnet",
      endpoint: "/v1/messages",
      provider: "anthropic",
      providerId: "prov2",
      agent: "claude-code",
      labels: ["env:prod"],
      status: 502,
      promptTokens: 100,
      completionTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cost: "3.0000000000",
    },
  ];
  recordedDb.reset({
    ...entityHandlers,
    RequestLog: { all: () => logRows },
    UsageLabelDaily: { groupBy: () => [{ label: "env", rows: 2 }] },
  });

  const result = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    loadCostExplorer({ days: 7, groupBy: "provider", breakdownBy: "model", metric: "cost" }),
  );
  assert.equal(result.source, "logs");
  assert.equal(result.truncated, false);
  assert.equal(result.rowCap, EXPLORER_LOG_ROW_CAP);
  assert.deepEqual(
    result.rows.map((row) => [row.id, row.label, row.cost, row.errors]),
    [
      ["prov1", "OpenAI EU", 6, 0],
      ["prov2", "Anthropic Direct", 3, 1],
    ],
  );
  assert.deepEqual(
    result.rows[0]?.children?.map((child) => [child.id, child.cost]),
    [
      ["gpt-4o", 5.5],
      ["gpt-4o-mini", 0.5],
    ],
  );
  assert.equal(recordedDb.called("UsageDaily", "all").length, 0);

  recordedDb.reset({
    ...entityHandlers,
    RequestLog: {
      all: () => Array.from({ length: EXPLORER_LOG_ROW_CAP + 1 }, () => logRows[0]!),
    },
    UsageLabelDaily: { groupBy: () => [] },
  });
  const capped = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    loadCostExplorer({ days: 7, groupBy: "agent" }),
  );
  assert.equal(capped.source, "logs");
  assert.equal(capped.truncated, true);
  assert.equal(capped.totals.requests, EXPLORER_LOG_ROW_CAP);
});

test("loadCostExplorer enforces company scope: drops org dimension, filters queries to company, and hides provider connection names", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  recordedDb.reset({
    ...entityHandlers,
    UsageDaily: { all: () => rollupRows.slice(0, 2) },
    UsageLabelDaily: { groupBy: () => [{ label: "env", rows: 1 }] },
  });

  const scoped = principal(["spend:read", "spend:read-all"], "o1");
  const rollupResult = await runAsPrincipal(scoped, () =>
    loadCostExplorer({ days: 7, groupBy: "org", breakdownBy: "team", orgId: "o2" }),
  );
  assert.equal(rollupResult.companyView, true);
  assert.equal(rollupResult.availableDimensions.includes("org"), false);
  assert.equal(rollupResult.groupBy, "model");
  assert.equal(rollupResult.breakdownBy, "team");
  assert.deepEqual(rollupResult.filterOptions.orgs, []);
  assert.deepEqual(rollupResult.labelKeys, ["cost_center", "env"]);
  const dailyCall = recordedDb.called("UsageDaily", "all")[0];
  assert.ok(dailyCall);
  assert.deepEqual(equalities(dailyCall.where), [
    ["orgId", "o2"],
    ["orgId", "o1"],
  ]);

  recordedDb.reset({
    ...entityHandlers,
    RequestLog: {
      all: () => [
        {
          createdAt: new Date(),
          keyId: "k1",
          userId: "u1",
          teamId: "t1",
          orgId: "o1",
          projectId: "p1",
          memberId: "m1",
          model: "gpt-4o",
          endpoint: "/v1/chat/completions",
          provider: "openai",
          providerId: "prov1",
          agent: "",
          labels: [],
          status: 200,
          promptTokens: 100,
          completionTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cost: "1.2500000000",
        },
      ],
    },
    UsageLabelDaily: { groupBy: () => [] },
  });
  const logResult = await runAsPrincipal(scoped, () =>
    loadCostExplorer({ days: 7, groupBy: "provider" }),
  );
  assert.equal(logResult.source, "logs");
  assert.equal(recordedDb.called("ProviderConnection", "all").length, 0);
  assert.deepEqual(
    logResult.rows.map((row) => [row.id, row.label]),
    [["openai", "openai"]],
  );
  const logCall = recordedDb.called("RequestLog", "all")[0];
  assert.ok(logCall);
  assert.equal(conditionOn(logCall.where, "orgId", "eq")?.value, "o1");
});

test("loadCostExplorer rejects callers without spend:read before touching the database", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  recordedDb.reset(entityHandlers);
  await assert.rejects(
    runAsPrincipal(principal([]), () => loadCostExplorer({ days: 7, groupBy: "model" })),
    /FORBIDDEN/,
  );
  assert.deepEqual(recordedDb.calls, []);
});

test("usageQuerySchema accepts legacy label:<key> and new group_by / breakdown_by dimensions and budgetUpdateSchema updates duration copy", () => {
  const legacy = usageQuerySchema.parse({ group_by: "label:Cost-Center" });
  assert.equal(legacy.group_by, "label:cost_center");
  assert.equal(legacy.breakdown_by, null);
  assert.equal(legacy.metric, "cost");

  const cross = usageQuerySchema.parse({
    group_by: "team",
    breakdown_by: "model",
    metric: "cache_savings",
    label: "env:prod",
  });
  assert.equal(cross.group_by, "team");
  assert.equal(cross.breakdown_by, "model");
  assert.equal(cross.metric, "cacheSavings");
  assert.deepEqual(cross.label, { key: "env", value: "prod" });

  for (const dim of ["model", "org", "team", "project", "member", "key", "user", "provider", "endpoint", "agent"]) {
    assert.equal(usageQuerySchema.parse({ group_by: dim }).group_by, dim);
  }

  const same = usageQuerySchema.safeParse({ group_by: "team", breakdown_by: "team" });
  assert.equal(same.success, false);
  assert.deepEqual(same.error.issues[0]?.path, ["breakdown_by"]);

  const sameDefault = usageQuerySchema.safeParse({ breakdown_by: "model" });
  assert.equal(sameDefault.success, false);
  assert.deepEqual(sameDefault.error.issues[0]?.path, ["breakdown_by"]);

  const badDim = usageQuerySchema.safeParse({ group_by: "invalid_dim" });
  assert.equal(badDim.success, false);

  const labelConflict = usageQuerySchema.safeParse({ group_by: "label:env", label: "feature:chat" });
  assert.equal(labelConflict.success, false);
  assert.deepEqual(labelConflict.error.issues[0]?.path, ["group_by"]);

  const badDuration = budgetUpdateSchema.safeParse({ max_budget: 10, budget_duration: "forever" });
  assert.equal(badDuration.success, false);
  assert.equal(
    badDuration.error.issues[0]?.message,
    "use hourly, daily, weekly, monthly, an hour count like 5h, or a day count like 30d",
  );
});

test("serializeUsage includes snake_case explorer rows and breakdown while preserving legacy fields", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  recordedDb.reset({
    ...entityHandlers,
    UsageDaily: { all: () => rollupRows },
    UsageLabelDaily: { groupBy: () => [] },
  });
  const explorer = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    loadCostExplorer({ days: 7, groupBy: "team", breakdownBy: "model", metric: "cacheSavings" }),
  );
  const usageSource: UsageSource = {
    days: 7,
    model: "",
    teamId: "",
    orgId: "",
    projectId: "",
    memberId: "",
    keyId: "",
    userId: "",
    spend: 12,
    tokens: 7000,
    count: 34,
    errors: 4,
    rate429: 0,
    latency: 0,
    p95Latency: 0,
    cacheRead: 750,
    cacheWrite: 0,
    cacheSavings: 2.5,
    cacheHitRate: 0.1,
    daily: [],
    byModel: [{ name: "gpt-4o", spend: 10, prompt: 4000, completion: 2500 }],
    byTeam: [],
    byOrg: [],
    byProject: [],
    byMember: [],
    byKey: [],
    byUser: [],
    chargeback: [],
  };
  const serialized = serializeUsage(usageSource, explorer) as Record<string, unknown> & {
    explorer: {
      group_by: string;
      breakdown_by: string | null;
      metric: string;
      source: string;
      truncated: boolean;
      rows: { id: string | null; label: string | null; breakdown?: { id: string | null; prompt_tokens: number }[] }[];
    };
  };
  assert.equal(serialized.group_by, "team");
  assert.equal(serialized.breakdown_by, "model");
  assert.equal(Array.isArray(serialized.by_model), true);
  assert.equal(serialized.explorer.group_by, "team");
  assert.equal(serialized.explorer.breakdown_by, "model");
  assert.equal(serialized.explorer.metric, "cache_savings");
  assert.equal(serialized.explorer.source, "rollup");
  assert.equal(serialized.explorer.truncated, false);
  assert.equal(serialized.explorer.rows[0]?.id, "t2");
  assert.equal(serialized.explorer.rows[0]?.label, "Research");
  assert.equal(serialized.explorer.rows[0]?.breakdown?.[0]?.id, "gpt-4o");
  assert.equal(serialized.explorer.rows[0]?.breakdown?.[0]?.prompt_tokens, 3000);
});

test("explorer URL query helpers round-trip range, dimensions, metric, and filters cleanly", () => {
  assert.deepEqual(explorerQueryFromSearch(""), DEFAULT_EXPLORER_QUERY);
  const parsed = explorerQueryFromSearch(
    "?tab=explorer&days=1&groupBy=provider&breakdownBy=label%3AEnv&metric=tokens&teamId=t1",
  );
  assert.deepEqual(parsed, {
    ...DEFAULT_EXPLORER_QUERY,
    days: 1,
    groupBy: "provider",
    breakdownBy: "label:env",
    metric: "tokens",
    teamId: "t1",
  });
  const params = explorerQueryParams(parsed);
  assert.equal(params.days, "1");
  assert.equal(params.groupBy, "provider");
  assert.equal(params.breakdownBy, "label:env");
  assert.equal(params.metric, "tokens");
  assert.equal(params.teamId, "t1");
  assert.equal(params.orgId, null);

  const duplicate = explorerQueryFromSearch("?groupBy=team&breakdownBy=team");
  assert.equal(duplicate.groupBy, "team");
  assert.equal(duplicate.breakdownBy, "");
});

test("GET /api/mgmt/usage passes through explorer payload when group_by or breakdown_by is specified", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  const { GET } = await import("@/app/api/mgmt/usage/route");
  const managementKey = "sk-mgmt-testkey1234567890abcdef";
  const { createHash } = await import("node:crypto");
  const keyHash = createHash("sha256").update(managementKey).digest("hex");

  const mgmtLookups = {
    ...entityHandlers,
    ManagementKey: {
      first: (call: DbCall) =>
        (call.where[0] as { hash?: string } | undefined)?.hash === keyHash
          ? {
              id: "mk1",
              userId: "u-mgmt",
              permissions: ["spend:read", "spend:read-all"],
              expiresAt: null,
              lastUsedAt: new Date(),
              user: {
                id: "u-mgmt",
                username: "api",
                email: "api@example.com",
                orgId: null,
                blocked: false,
                isOwner: false,
                credentialsSuspendedAt: null,
                role: { id: "r1", templateKey: "admin", name: "Admin", permissions: ["spend:read", "spend:read-all"] },
              },
            }
          : null,
      updateAndCount: () => 1,
    },
    UsageDaily: { all: () => rollupRows },
    UsageLabelDaily: { groupBy: () => [] },
    RequestLog: { aggregate: () => ({ rows: 1 }), first: () => ({ latencyMs: 120 }) },
  };

  recordedDb.reset(mgmtLookups);
  const resWithExplorer = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    GET(
      new Request("http://hub.local/api/mgmt/usage?days=7&group_by=team&breakdown_by=model", {
        headers: { authorization: `Bearer ${managementKey}` },
      }),
      { params: Promise.resolve({}) },
    ),
  );
  assert.equal(resWithExplorer.status, 200);
  const body = (await resWithExplorer.json()) as Record<string, unknown> & {
    group_by: string;
    breakdown_by: string;
    by_model: unknown[];
    explorer: { group_by: string; breakdown_by: string; rows: { id: string; breakdown: unknown[] }[] };
  };
  assert.equal(body.group_by, "team");
  assert.equal(body.breakdown_by, "model");
  assert.ok(Array.isArray(body.by_model));
  assert.equal(body.explorer.group_by, "team");
  assert.equal(body.explorer.breakdown_by, "model");
  assert.equal(body.explorer.rows[0]?.id, "t1");
  assert.equal(body.explorer.rows[0]?.breakdown.length, 2);

  recordedDb.reset(mgmtLookups);
  const resPlain = await runAsPrincipal(principal(["spend:read", "spend:read-all"]), () =>
    GET(
      new Request("http://hub.local/api/mgmt/usage?days=7", {
        headers: { authorization: `Bearer ${managementKey}` },
      }),
      { params: Promise.resolve({}) },
    ),
  );
  assert.equal(resPlain.status, 200);
  const plainBody = (await resPlain.json()) as Record<string, unknown>;
  assert.equal(plainBody.group_by, null);
  assert.equal("explorer" in plainBody, false);
});
