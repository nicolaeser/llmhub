import assert from "node:assert/strict";
import { test, beforeEach } from "bun:test";
import { spyDuringTest } from "./support/test-spies";
import { recordedDb, type DbCall, type DbHandler } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";

type Row = Record<string, unknown>;
type Update = { model: string; where: unknown; data: unknown };

const HOLDER_TABLES = ["VirtualKey", "User", "Member", "Team", "Organization", "Project"] as const;
const DAY_MS = 86_400_000;
const NOW = new Date("2026-10-12T12:00:00Z");

const calls = recordedDb.calls;
const tables = new Map<string, Map<string, Row>>();
let failSpendResets = false;
let beforeUpdate: ((model: string, id: string) => void) | null = null;

function table(model: string): Map<string, Row> {
  const rows = tables.get(model) ?? new Map<string, Row>();
  tables.set(model, rows);
  return rows;
}

function selects(call: DbCall, field: string): boolean {
  return call.steps.some((step) => step.method === "select" && step.args.includes(field));
}

function holderHandlers(model: string): Record<string, DbHandler> {
  return {
    all: (call) => {
      if (failSpendResets && selects(call, "budgetDuration")) throw new Error("spend reset query failed");
      return [...table(model).values()].map((row) => ({ ...row }));
    },
    updateAndCount: (call) => {
      const [where] = call.where as Row[];
      if ((call.data as Row).spend !== "0" || where?.id === undefined) return 0;
      beforeUpdate?.(model, String(where.id));
      const rows = [...table(model).values()].filter((row) => matchesWhere(row, call.where));
      for (const row of rows) Object.assign(row, call.data);
      return rows.length;
    },
  };
}

recordedDb.base = Object.fromEntries(HOLDER_TABLES.map((model) => [model, holderHandlers(model)]));
delete process.env.SMTP_URL;
delete process.env.REDIS_URL;

beforeEach(() => {
  recordedDb.reset();
  tables.clear();
  failSpendResets = false;
  beforeUpdate = null;
});

function holder(model: string, id: string, over: Row = {}): Row {
  const row = {
    id,
    spend: 42,
    maxBudget: 0,
    budgetDuration: "",
    spendResetAt: null,
    createdAt: new Date(NOW.getTime() - 60 * DAY_MS),
    ...over,
  };
  table(model).set(id, row);
  return row;
}

function updates(model?: string): Update[] {
  return calls
    .filter((call) => call.method === "updateAndCount" && (call.data as Row).spend === "0" && (!model || call.model === model))
    .map((call) => ({ model: call.model, where: call.where[0], data: call.data }));
}

test("runSpendResets zeroes spend on every budget holder whose period elapsed", async () => {
  const { runSpendResets } = await import("@/worker/jobs");
  const lastReset = new Date(NOW.getTime() - 2 * DAY_MS);
  for (const model of HOLDER_TABLES) {
    holder(model, `${model}_elapsed`, { budgetDuration: "1d", spendResetAt: lastReset });
    holder(model, `${model}_fresh`, { budgetDuration: "1d", spendResetAt: new Date(NOW.getTime() - 3_600_000) });
    holder(model, `${model}_never_reset`, { budgetDuration: "7d", createdAt: new Date(NOW.getTime() - 8 * DAY_MS) });
    holder(model, `${model}_young`, { budgetDuration: "7d", createdAt: new Date(NOW.getTime() - DAY_MS) });
    holder(model, `${model}_lifetime`, { budgetDuration: "" });
  }

  const pending = runSpendResets(NOW);
  assert.ok(pending instanceof Promise);
  assert.equal(await pending, HOLDER_TABLES.length * 2);

  for (const model of HOLDER_TABLES) {
    assert.deepEqual(
      updates(model).map(({ where, data }) => ({ where, data })),
      [
        { where: { id: `${model}_elapsed`, spendResetAt: lastReset }, data: { spend: "0", spendResetAt: NOW } },
        { where: { id: `${model}_never_reset`, spendResetAt: null }, data: { spend: "0", spendResetAt: NOW } },
      ],
      model,
    );
    for (const id of ["fresh", "young", "lifetime"]) {
      assert.equal(table(model).get(`${model}_${id}`)!.spend, 42, `${model}_${id}`);
    }
  }
});

test("the spend reset sweep keeps a charge made after the gateway already reset the period", async () => {
  const { runSpendResets } = await import("@/worker/jobs");
  const elapsed = { budgetDuration: "1d", spendResetAt: new Date(NOW.getTime() - 2 * DAY_MS) };
  holder("User", "first", { ...elapsed, spend: 5 });
  holder("User", "racing", { ...elapsed, spend: 90 });
  const gatewayReset = new Date(NOW.getTime() + 1_000);
  beforeUpdate = (model, id) => {
    if (model === "User" && id === "first") Object.assign(table("User").get("racing")!, { spend: 3, spendResetAt: gatewayReset });
  };
  assert.equal(await runSpendResets(NOW), 1);
  assert.equal(table("User").get("first")!.spend, "0");
  assert.equal(table("User").get("racing")!.spend, 3);
  assert.equal(table("User").get("racing")!.spendResetAt, gatewayReset);
});

test("the maintenance sweep runs spend resets with its clock and survives their failure", async () => {
  const { runMaintenanceSweep } = await import("@/worker/jobs");
  const lastReset = new Date(NOW.getTime() - 2 * DAY_MS);
  holder("User", "user_elapsed", { budgetDuration: "1d", spendResetAt: lastReset });
  await runMaintenanceSweep(NOW);
  assert.deepEqual(updates(), [
    { model: "User", where: { id: "user_elapsed", spendResetAt: lastReset }, data: { spend: "0", spendResetAt: NOW } },
  ]);
  assert.equal(table("User").get("user_elapsed")!.spend, "0");

  holder("User", "user_elapsed", { budgetDuration: "1d", spendResetAt: new Date(NOW.getTime() - 2 * DAY_MS) });
  calls.length = 0;
  failSpendResets = true;
  const logged = spyDuringTest(console, "error").mockImplementation(() => {});
  await runMaintenanceSweep(NOW);
  assert.deepEqual(updates(), []);
  const failures = logged.mock.calls
    .map((call) => JSON.parse(String(call[0])))
    .filter((line) => line.event === "worker.job_failed" && line.job === "spend_resets");
  assert.deepEqual(
    failures.map((line) => line.err),
    ["spend reset query failed"],
  );
  assert.ok(recordedDb.called("Project", "all").some((call) => selects(call, "alias")));
});

test("runBudgetAlerts includes projects", async () => {
  const { runBudgetAlerts } = await import("@/worker/jobs");
  holder("Project", "proj_hot", { alias: "Checkout", spend: "85", maxBudget: "100" });
  holder("Project", "proj_cold", { alias: "Search", spend: "10", maxBudget: "100" });

  assert.equal(await runBudgetAlerts(), 1);

  const audits = recordedDb.called("GatewayAuditLog", "create").map((call) => call.data as Row);
  assert.deepEqual(
    audits.map((data) => [data.objectType, data.objectId, JSON.parse(String(data.afterJson))]),
    [["project", "proj_hot", { threshold: 80, spend: 85, cap: 100 }]],
  );
  const [state] = recordedDb.called("Setting", "upsert");
  const { create } = state!.data as { create: Row };
  assert.equal(create.key, "budget_alert_state");
  assert.deepEqual(JSON.parse(String(create.value)), { "project:proj_hot": "100:80" });
});
