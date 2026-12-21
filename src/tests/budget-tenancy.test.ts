import assert from "node:assert/strict";
import { test, beforeEach } from "bun:test";
import { digest } from "@/lib/crypto";
import { GateError } from "@/lib/gateway/errors";
import { capExceeded } from "@/lib/gateway/billing/period";
import type { Principal } from "@/types/gateway";
import type { Deployment } from "@/types/routing";
import { recordedDb, type DbCall, type DbHandler } from "./support/recorded-db";
import { applyIncrement, matchesWhere } from "./support/db-match";

type Row = Record<string, unknown>;
type Charge = { method: string; where: unknown; data: unknown; count: number | undefined };

const HOLDER_TABLES = ["VirtualKey", "User", "Member", "Project", "Team", "Organization"] as const;
const DAY_MS = 86_400_000;

const calls = recordedDb.calls;
const counts = new Map<DbCall, number>();
const tables = new Map<string, Map<string, Row>>();
const staleReads = new Map<string, Row>();
const tempBudgets: Row[] = [];

function table(model: string): Map<string, Row> {
  const rows = tables.get(model) ?? new Map<string, Row>();
  tables.set(model, rows);
  return rows;
}

function matching(model: string, where: readonly unknown[]): Row[] {
  return [...table(model).values()].filter((row) => matchesWhere(row, where));
}

function holderHandlers(model: string): Record<string, DbHandler> {
  return {
    first: (call) => {
      const [row] = matching(model, call.where);
      if (!row) return null;
      return { ...(staleReads.get(`${model}:${String(row.id)}`) ?? row) };
    },
    updateAndCount: (call) => {
      const rows = matching(model, call.where);
      for (const row of rows) Object.assign(row, call.data);
      counts.set(call, rows.length);
      return rows.length;
    },
    increment: (call) => {
      const [match, add] = call.args as [Row, Row];
      const rows = matching(model, [match]);
      for (const row of rows) applyIncrement(row, add);
      return rows.length;
    },
  };
}

recordedDb.base = {
  ...Object.fromEntries(HOLDER_TABLES.map((model) => [model, holderHandlers(model)])),
  TempBudget: { all: (call) => tempBudgets.filter((boost) => matchesWhere(boost, call.where)) },
};
delete process.env.REDIS_URL;

beforeEach(async () => {
  recordedDb.reset();
  counts.clear();
  tables.clear();
  staleReads.clear();
  tempBudgets.length = 0;
  const { resetRateLimitMemory } = await import("@/lib/rate-limit/shared");
  resetRateLimitMemory();
});

function holder(model: string, id: string, over: Row = {}): Row {
  const row = {
    id,
    spend: 0,
    maxBudget: 0,
    budgetDuration: "",
    spendResetAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    blocked: false,
    ...over,
  };
  table(model).set(id, row);
  return row;
}

function token(id: string): string {
  return `sk-test-${id}`;
}

function keyRow(id: string, over: Row = {}): Row {
  const row = {
    id,
    hash: digest(token(id)),
    prefix: `sk-${id}`,
    keyAlias: id,
    kind: "api",
    mcpServerIds: [],
    knowledgeStoreIds: [],
    userId: null,
    teamId: null,
    orgId: null,
    projectId: null,
    memberId: null,
    models: [],
    maxBudget: 0,
    spend: 0,
    rpmLimit: 0,
    tpmLimit: 0,
    maxRequestCost: 0,
    budgetDuration: "",
    spendResetAt: null,
    expiresAt: null,
    allowedIps: [],
    allowedEndpoints: [],
    accessWindows: [],
    accessTimeZone: "UTC",
    blocked: false,
    logContent: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    templates: [],
    ...over,
  };
  table("VirtualKey").set(id, row);
  return row;
}

function chainPrincipal(): Principal {
  return {
    actor: "sk-k",
    key: { token_id: "k", project_id: "p", member_id: "stale_member", max_request_cost: 0 } as Principal["key"],
    userId: "u",
    memberId: "m",
    teamId: "t",
    orgId: "o",
    models: [],
    routeLimits: {},
  };
}

const CHAIN = [
  ["key", "VirtualKey", "k"],
  ["user", "User", "u"],
  ["member", "Member", "m"],
  ["project", "Project", "p"],
  ["team", "Team", "t"],
  ["org", "Organization", "o"],
] as const;

const deployment: Deployment = {
  id: "dep_1",
  kind: "openai",
  base_url: "https://upstream.example.invalid/v1",
  model: "gpt-4o",
  weight: 1,
  cost_input_per_1k: 1,
  cost_output_per_1k: 2,
  provider_id: "",
};

function rejectsWith(status: number, code: string, message?: string) {
  return (err: unknown) => {
    assert.ok(err instanceof GateError, String(err));
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    if (message !== undefined) assert.equal(err.message, message);
    return true;
  };
}

function charged(model: string): Charge[] {
  return calls
    .filter(
      (call) =>
        call.model === model && (call.method === "increment" || (call.method === "updateAndCount" && (call.data as Row).spend !== undefined)),
    )
    .map((call) => ({
      method: call.method,
      where: call.where[0],
      data: call.method === "increment" ? call.args[1] : call.data,
      count: counts.get(call),
    }));
}

test("capExceeded treats 0 as unlimited and extra as headroom", () => {
  assert.equal(capExceeded(100, 0), false);
  assert.equal(capExceeded(12, 10, 5), false);
  assert.equal(capExceeded(15, 10, 5), true);
});

test("assertBudget checks the whole chain: key, user, member, project, team, and org", async () => {
  const { assertBudget } = await import("@/lib/gateway/billing/billing");
  for (const [kind, model, id] of CHAIN) {
    for (const [, other, otherId] of CHAIN) holder(other, otherId, { spend: 10, maxBudget: 100 });
    table(model).get(id)!.spend = 100;
    await assert.rejects(assertBudget(chainPrincipal()), rejectsWith(429, "budget_exceeded", `${kind} budget exceeded`));
  }

  for (const [, model, id] of CHAIN) holder(model, id, { spend: 10, maxBudget: 100 });
  holder("Member", "m", { spend: 15, maxBudget: 20 });
  holder("Member", "stale_member", { spend: 50, maxBudget: 20 });
  calls.length = 0;
  assert.deepEqual(await assertBudget(chainPrincipal()), { cap: { limit: 5, budget: "member" }, ceilings: [] });
  assert.deepEqual(new Set(calls.map((call) => call.model)), new Set([...HOLDER_TABLES, "TempBudget"]));

  holder("Member", "m", { spend: 25, maxBudget: 20 });
  tempBudgets.push({ entityType: "member", entityId: "m", amount: "12", until: new Date(Date.now() + DAY_MS) });
  assert.deepEqual(await assertBudget(chainPrincipal()), { cap: { limit: 7, budget: "member" }, ceilings: [] });
});

test("assertBudget turns hard and capped soft budgets into ceilings and keeps open soft budgets as the cost cap", async () => {
  const { assertBudget } = await import("@/lib/gateway/billing/billing");
  for (const [, model, id] of CHAIN) holder(model, id);
  holder("Member", "m", { spend: 15, maxBudget: 20 });
  holder("Team", "t", { spend: 10, maxBudget: 50, budgetMode: "soft", budgetOverrunPct: 10 });
  holder("Organization", "o", { spend: 40, maxBudget: 100, budgetMode: "hard", budgetOverrunPct: 30 });
  tempBudgets.length = 0;
  tempBudgets.push({ entityType: "org", entityId: "o", amount: "20", until: new Date(Date.now() + DAY_MS) });
  const limits = await assertBudget(chainPrincipal());
  assert.deepEqual(limits.cap, { limit: 5, budget: "member" });
  assert.deepEqual(
    limits.ceilings.map((ceiling) => [ceiling.kind, ceiling.id, Math.round(ceiling.limit * 100) / 100]),
    [
      ["team", "t", 55],
      ["org", "o", 120],
    ],
  );

  holder("Organization", "o", { spend: 120, maxBudget: 100, budgetMode: "hard" });
  await assert.rejects(assertBudget(chainPrincipal()), rejectsWith(429, "budget_exceeded", "org budget exceeded"));
  tempBudgets.length = 0;
});

test("recordUsage charges the user and member budgets alongside key, team, org, and project", async () => {
  const { recordUsage } = await import("@/lib/gateway/billing/billing");
  for (const [, model, id] of CHAIN) holder(model, id, { spend: 1 });
  const cost = await recordUsage({
    principal: chainPrincipal(),
    model: "api/gpt",
    deployment,
    usage: { prompt_tokens: 1000, completion_tokens: 1000 },
    status: 200,
    outcome: "ok",
    latencyMs: 10,
  });
  assert.equal(cost, 3);

  for (const [, model, id] of CHAIN) {
    assert.deepEqual(
      charged(model).map((call) => ({ method: call.method, where: call.where, data: call.data })),
      [{ method: "increment", where: { id }, data: { spend: cost } }],
      model,
    );
    assert.equal(table(model).get(id)!.spend, 4, model);
  }
  const marked = calls.filter((call) => call.method === "updateAndCount" && (call.data as Row).lastUsedAt);
  assert.deepEqual(
    marked.map((call) => [call.model, (call.where[0] as Row).id]),
    [["VirtualKey", "k"]],
  );
  const usage = calls.find((call) => call.model === "UsageDaily" && call.method === "add");
  assert.deepEqual(usage?.args[0], {
    day: new Date().toISOString().slice(0, 10),
    keyId: "k",
    teamId: "t",
    orgId: "o",
    projectId: "p",
    memberId: "m",
    userId: "u",
    model: "gpt",
  });

  calls.length = 0;
  await recordUsage({ principal: chainPrincipal(), model: "gpt", status: 500, outcome: "error", latencyMs: 1 });
  for (const model of HOLDER_TABLES) assert.deepEqual(charged(model), [], model);
});

test("period resets only win once under concurrency", async () => {
  const { assertBudget } = await import("@/lib/gateway/billing/billing");
  const user: Principal = { actor: "u", userId: "u", memberId: "", teamId: "", orgId: "", models: [], routeLimits: {} };
  const staleReset = new Date(Date.now() - 2 * DAY_MS);
  const otherReset = new Date(Date.now() - 1_000);

  holder("User", "u", { spend: 3, maxBudget: 100, budgetDuration: "1d", spendResetAt: otherReset });
  staleReads.set("User:u", { ...table("User").get("u"), spend: 90, spendResetAt: staleReset });
  assert.deepEqual(await assertBudget(user), { cap: { limit: 100, budget: "user" }, ceilings: [] });
  assert.deepEqual(
    charged("User").map((call) => call.where),
    [{ id: "u", spendResetAt: staleReset }],
  );
  assert.equal(table("User").get("u")!.spend, 3);
  assert.equal(table("User").get("u")!.spendResetAt, otherReset);

  staleReads.clear();
  calls.length = 0;
  holder("User", "u", { spend: 90, maxBudget: 100, budgetDuration: "1d", spendResetAt: staleReset });
  await Promise.all([assertBudget(user), assertBudget(user), assertBudget(user)]);
  const won = charged("User").filter((call) => call.count === 1);
  assert.equal(won.length, 1);
  assert.equal(table("User").get("u")!.spend, "0");
  assert.equal(table("User").get("u")!.spendResetAt, (won[0].data as Row).spendResetAt);
});

test("key principals resolve tenancy live and reject inactive owners", async () => {
  const { authenticateBearer, keyPrincipal } = await import("@/lib/gateway/access/principal");
  holder("Member", "m1", { orgId: "org_live", teamId: "team_live" });
  holder("Project", "p1", { orgId: "org_p", teamId: "team_p" });
  holder("User", "owner", { orgId: "org_owner" });
  holder("User", "orgless", { orgId: null });
  keyRow("member_key", { memberId: "m1", userId: "console_user", teamId: "stale_team", orgId: "stale_org" });
  keyRow("project_key", { projectId: "p1", userId: "console_user", teamId: "stale_team", orgId: "stale_org" });
  keyRow("owner_key", { userId: "owner", teamId: "stale_team", orgId: "stale_org" });
  keyRow("orgless_key", { userId: "orgless", orgId: "org_issued" });
  keyRow("orgless_platform_key", { userId: "orgless", orgId: null });
  keyRow("ownerless_key", { orgId: "stale_org" });

  const tenancy = (p: Principal) => ({ userId: p.userId, memberId: p.memberId, teamId: p.teamId, orgId: p.orgId });
  assert.deepEqual(tenancy(await authenticateBearer(token("member_key"))), {
    userId: "",
    memberId: "m1",
    teamId: "team_live",
    orgId: "org_live",
  });
  assert.deepEqual(tenancy(await authenticateBearer(token("project_key"))), {
    userId: "",
    memberId: "",
    teamId: "team_p",
    orgId: "org_p",
  });
  const project = await authenticateBearer(token("project_key"));
  assert.equal(project.key?.project_id, "p1");
  assert.deepEqual(tenancy(await authenticateBearer(token("owner_key"))), {
    userId: "owner",
    memberId: "",
    teamId: "",
    orgId: "org_owner",
  });
  assert.deepEqual(tenancy(await authenticateBearer(token("orgless_key"))), {
    userId: "orgless",
    memberId: "",
    teamId: "",
    orgId: "org_issued",
  });
  assert.deepEqual(tenancy(await authenticateBearer(token("orgless_platform_key"))), {
    userId: "orgless",
    memberId: "",
    teamId: "",
    orgId: "",
  });

  table("Member").get("m1")!.teamId = "team_moved";
  assert.equal((await keyPrincipal("member_key"))?.teamId, "team_moved");

  const inactive = rejectsWith(401, "invalid_api_key", "api key owner is not active");
  await assert.rejects(authenticateBearer(token("ownerless_key")), inactive);
  table("Member").get("m1")!.blocked = true;
  table("User").get("owner")!.blocked = true;
  table("Project").delete("p1");
  for (const id of ["member_key", "project_key", "owner_key"]) {
    await assert.rejects(authenticateBearer(token(id)), inactive, id);
    assert.equal(await keyPrincipal(id), null, id);
  }
  await assert.rejects(authenticateBearer(token("unknown_key")), rejectsWith(401, "invalid_api_key", "invalid api key"));
});

test("key principals carry the longest pause of their person, project, department, and company", async () => {
  const { authenticateBearer, keyPrincipal } = await import("@/lib/gateway/access/principal");
  const { allowUnpaused } = await import("@/lib/gateway/access/gate");
  const later = new Date(Date.now() + 3_600_000);
  holder("Member", "m1", { orgId: "org1", teamId: "team1", paused: false, pausedUntil: null });
  holder("Project", "p1", { orgId: "org1", teamId: null, paused: true, pausedUntil: null });
  holder("Team", "team1", { paused: true, pausedUntil: later });
  holder("Organization", "org1", { paused: false, pausedUntil: null });
  holder("User", "owner", { orgId: "org1" });
  keyRow("member_key", { memberId: "m1" });
  keyRow("project_key", { projectId: "p1" });
  keyRow("owner_key", { userId: "owner" });

  const member = await authenticateBearer(token("member_key"));
  assert.deepEqual(member.scopePause, { scope: "team", until: later.toISOString() });
  assert.throws(() => allowUnpaused(member), rejectsWith(403, "key_paused", `this key's department is paused until ${later.toISOString()}`));
  assert.deepEqual((await authenticateBearer(token("project_key"))).scopePause, { scope: "project", until: "" });
  assert.equal((await authenticateBearer(token("owner_key"))).scopePause, undefined);

  table("Organization").get("org1")!.paused = true;
  assert.deepEqual((await authenticateBearer(token("member_key"))).scopePause, { scope: "org", until: "" });
  assert.deepEqual((await authenticateBearer(token("owner_key"))).scopePause, { scope: "org", until: "" });
  assert.deepEqual((await keyPrincipal("member_key"))?.scopePause, { scope: "org", until: "" });

  table("Organization").get("org1")!.paused = false;
  table("Team").get("team1")!.pausedUntil = new Date(Date.now() - 1000);
  table("Project").get("p1")!.paused = false;
  for (const id of ["member_key", "project_key", "owner_key"]) {
    const principal = await authenticateBearer(token(id));
    assert.equal(principal.scopePause, undefined, id);
    assert.doesNotThrow(() => allowUnpaused(principal), id);
  }
});

test("customer keys are never billed to the console user who created them", async () => {
  const { authenticateBearer } = await import("@/lib/gateway/access/principal");
  const { assertBudget, recordUsage } = await import("@/lib/gateway/billing/billing");
  holder("User", "console_user", { spend: 500, maxBudget: 10 });
  holder("Member", "m1", { orgId: "org_live", teamId: "" });
  holder("Project", "p1", { orgId: "org_p", teamId: "" });
  keyRow("member_key", { memberId: "m1", userId: "console_user" });
  keyRow("project_key", { projectId: "p1", userId: "console_user" });

  for (const id of ["member_key", "project_key"]) {
    const principal = await authenticateBearer(token(id));
    assert.equal(principal.userId, "", id);
    assert.deepEqual(await assertBudget(principal), { cap: null, ceilings: [] }, id);
    calls.length = 0;
    await recordUsage({
      principal,
      model: "gpt",
      deployment,
      usage: { prompt_tokens: 1000, completion_tokens: 0 },
      status: 200,
      outcome: "ok",
      latencyMs: 1,
    });
    assert.deepEqual(charged("User"), [], id);
    assert.ok(charged("VirtualKey").length, id);
    const spend = calls.find((call) => call.model === "SpendEvent");
    assert.equal((spend?.data as Row | undefined)?.userId, "", id);
  }
  assert.equal(table("User").get("console_user")!.spend, 500);
});

test("gateRequest admits through budgets, rate limits, and the request cost cap", async () => {
  const { gateRequest } = await import("@/lib/gateway/access/gate");
  const { incrementRateWindow } = await import("@/lib/rate-limit/shared");
  holder("User", "owner", { orgId: null });
  keyRow("gate_key", { userId: "owner", rpmLimit: 2, maxBudget: 10, spend: 4 });
  const request = (headers: Record<string, string> = {}) =>
    new Request("http://hub.local/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${token("gate_key")}`, ...headers },
    });

  const capped = await gateRequest(request({ "x-hub-max-cost": "0.5" }));
  assert.deepEqual(capped.trace?.costCap, { limit: 0.5, budget: null });
  const budgeted = await gateRequest(request());
  assert.deepEqual(budgeted.trace?.costCap, { limit: 6, budget: "key" });
  await assert.rejects(gateRequest(request()), rejectsWith(429, "rate_limit_exceeded", "rpm exceeded"));
  await assert.rejects(gateRequest(request({ "x-hub-max-cost": "-1" })), rejectsWith(400, "invalid_request"));

  table("VirtualKey").get("gate_key")!.spend = 10;
  const before = (await incrementRateWindow("gate_key", 0, 0)).rpm;
  await assert.rejects(gateRequest(request()), rejectsWith(429, "budget_exceeded", "key budget exceeded"));
  assert.equal((await incrementRateWindow("gate_key", 0, 0)).rpm, before);
});

test("admit gives session callers their user budget as the cost cap and counts their requests", async () => {
  const { admit, withTrace } = await import("@/lib/gateway/access/gate");
  const { sessionPrincipal } = await import("@/lib/gateway/access/principal");
  const { incrementRateWindow } = await import("@/lib/rate-limit/shared");
  holder("User", "console", { spend: 2, maxBudget: 5 });
  holder("Organization", "org_c", { spend: 0, maxBudget: 50 });
  const principal = withTrace(sessionPrincipal({ id: "console", orgId: "org_c" }), "/internal-api/playground/chat");
  await admit(principal);
  assert.deepEqual(principal.trace?.costCap, { limit: 3, budget: "user" });
  assert.equal((await incrementRateWindow("console", 0, 0)).rpm, 1);
  table("User").get("console")!.spend = 5;
  await assert.rejects(admit(principal), rejectsWith(429, "budget_exceeded", "user budget exceeded"));
});
