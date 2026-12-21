import { recordedDb, type DbCall } from "./support/recorded-db";
import { whereValue } from "./support/recorded-where";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { retentionCutoff, shorterRetention } from "@/worker/retention";
import { RETENTION_LEASE, runRetention } from "@/worker/retention-sweep";
import type { RetentionStep, RetentionTable, RetentionTask } from "@/types/jobs";

let enterprise: Record<string, number> = {};
let leaseHeld = false;

recordedDb.base = {
  Setting: {
    first: (call) =>
      whereValue(call.where, "key") === "enterprise" ? { key: "enterprise", value: JSON.stringify(enterprise) } : null,
    createAndCount: (call) =>
      (call.args[0] as { key: string; value: string }[]).filter((row) => !(leaseHeld && row.key === RETENTION_LEASE)).length,
  },
};

globalThis.fetch = (async () => {
  throw new Error("the sweep must not call out");
}) as typeof fetch;

const now = new Date("2026-09-09T00:00:00.000Z");

function daysBefore(days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

const RETENTION_QUERIES: Record<string, { model: string; method: string; field: string }> = {
  requestLog: { model: "RequestLog", method: "all", field: "createdAt" },
  requestLogContent: { model: "RequestLogContent", method: "all", field: "createdAt" },
  spendEvent: { model: "SpendEvent", method: "all", field: "createdAt" },
  gatewayAuditLog: { model: "GatewayAuditLog", method: "all", field: "createdAt" },
  userSecurityEvent: { model: "UserSecurityEvent", method: "all", field: "createdAt" },
  toolExecution: { model: "ToolExecution", method: "all", field: "startedAt" },
  approvalRequest: { model: "ApprovalRequest", method: "all", field: "decidedAt" },
  usageDaily: { model: "UsageDaily", method: "first", field: "day" },
  usageLabelDaily: { model: "UsageLabelDaily", method: "first", field: "day" },
};

type Clause = { field?: unknown; op?: unknown; args?: unknown[] };

function ordersBy(call: DbCall, field: string): boolean {
  return call.steps.some(
    (step) => step.method === "orderBy" && step.args.some((arg) => (arg as Clause | undefined)?.field === field),
  );
}

function cutoffOf(call: DbCall | undefined, field: string): string | null {
  const clause = call?.where.find((entry) => {
    const node = entry as Clause;
    return node.field === field && node.op === "lt";
  }) as Clause | undefined;
  const value = clause?.args?.[0];
  return value instanceof Date ? value.toISOString() : typeof value === "string" ? value : null;
}

async function sweepCutoffs(settings: Record<string, number>) {
  const { runMaintenanceSweep } = await import("@/worker/jobs");
  enterprise = settings;
  recordedDb.reset();
  await runMaintenanceSweep(now);
  return Object.fromEntries(
    Object.entries(RETENTION_QUERIES).map(([name, { model, method, field }]) => {
      const reads = recordedDb.called(model, method).filter((call) => ordersBy(call, field));
      assert.ok(reads.length <= 1, name);
      return [name, cutoffOf(reads[0], field)];
    }),
  );
}

test("request log retention is independent of spend and audit", async () => {
  const kept = { content_retention_days: 0, security_retention_days: 0 };
  const seven = await sweepCutoffs({ ...kept, log_retention_days: 7, spend_retention_days: 0, audit_retention_days: 0 });
  assert.deepEqual(
    { requestLog: seven.requestLog, spendEvent: seven.spendEvent, gatewayAuditLog: seven.gatewayAuditLog },
    { requestLog: daysBefore(7), spendEvent: null, gatewayAuditLog: null },
  );
  const finance = await sweepCutoffs({ ...kept, log_retention_days: 0, spend_retention_days: 30, audit_retention_days: 90 });
  assert.deepEqual(
    { requestLog: finance.requestLog, spendEvent: finance.spendEvent, gatewayAuditLog: finance.gatewayAuditLog },
    { requestLog: null, spendEvent: daysBefore(30), gatewayAuditLog: daysBefore(90) },
  );
});

test("unset retention removes request logs and content after 7 days and security activity after 90", async () => {
  assert.deepEqual(await sweepCutoffs({}), {
    requestLog: daysBefore(7),
    requestLogContent: daysBefore(7),
    spendEvent: null,
    gatewayAuditLog: null,
    userSecurityEvent: daysBefore(90),
    toolExecution: daysBefore(7),
    approvalRequest: null,
    usageDaily: null,
    usageLabelDaily: null,
  });
});

test("an explicit 0 keeps every table and explicit days are used as set", async () => {
  const forever = {
    log_retention_days: 0,
    content_retention_days: 0,
    spend_retention_days: 0,
    usage_retention_days: 0,
    audit_retention_days: 0,
    security_retention_days: 0,
  };
  assert.deepEqual(Object.values(await sweepCutoffs(forever)), Array(9).fill(null));
  const cutoffs = await sweepCutoffs({
    log_retention_days: 365,
    content_retention_days: 14,
    spend_retention_days: 400,
    usage_retention_days: 730,
    audit_retention_days: 180,
    security_retention_days: 60,
  });
  assert.deepEqual(cutoffs, {
    requestLog: daysBefore(365),
    requestLogContent: daysBefore(14),
    spendEvent: daysBefore(400),
    gatewayAuditLog: daysBefore(180),
    userSecurityEvent: daysBefore(60),
    toolExecution: daysBefore(14),
    approvalRequest: daysBefore(180),
    usageDaily: "2024-09-09",
    usageLabelDaily: "2024-09-09",
  });
  const [rejected] = recordedDb.called("ApprovalRequest", "all");
  assert.equal(whereValue(rejected?.where ?? [], "status"), "rejected");
});

test("a sweep that finds the retention lease taken deletes nothing", async () => {
  leaseHeld = true;
  try {
    assert.deepEqual(Object.values(await sweepCutoffs({})), Array(9).fill(null));
  } finally {
    leaseHeld = false;
  }
});

test("retentionCutoff still disables at 0 and the shorter set retention wins", () => {
  assert.equal(retentionCutoff(0, now), null);
  assert.equal(shorterRetention(0, 0), 0);
  assert.equal(shorterRetention(30, 0), 30);
  assert.equal(shorterRetention(30, 7), 7);
});

function backlogTask(name: RetentionTable, rows: number, log: string[]): RetentionTask & { left: () => number } {
  let left = rows;
  return {
    name,
    left: () => left,
    step: async (take): Promise<RetentionStep> => {
      log.push(name);
      const deleted = Math.min(take, left);
      left -= deleted;
      return { deleted, more: deleted === take };
    },
  };
}

test("runRetention deletes in chunks, takes turns between tables, and stops at the time budget", async () => {
  const log: string[] = [];
  let clock = 0;
  const logs = backlogTask("requestLogs", 10, log);
  const events = backlogTask("securityEvents", 3, log);
  const run = await runRetention([logs, events], {
    chunk: 2,
    budgetMs: 6,
    clock: () => clock++,
  });
  assert.deepEqual(log, ["requestLogs", "securityEvents", "requestLogs"]);
  assert.deepEqual(run.deleted, { requestLogs: 4, securityEvents: 2 });
  assert.deepEqual(run.backlog, ["requestLogs", "securityEvents"]);

  log.length = 0;
  clock = 0;
  const rest = await runRetention([logs, events], { chunk: 2, budgetMs: 1_000, clock: () => clock++ });
  assert.deepEqual(rest.deleted, { requestLogs: 6, securityEvents: 1 });
  assert.deepEqual(rest.backlog, []);
  assert.equal(logs.left() + events.left(), 0);
  assert.deepEqual(log, ["requestLogs", "securityEvents", "requestLogs", "requestLogs", "requestLogs"]);
});

test("runRetention keeps cleaning other tables when one fails", async () => {
  const log: string[] = [];
  const failing: RetentionTask = {
    name: "toolExecutions",
    step: async () => {
      log.push("toolExecutions");
      throw new Error("boom");
    },
  };
  const content = backlogTask("requestContents", 5, log);
  const run = await runRetention([failing, content], { chunk: 2 });
  assert.deepEqual(run.deleted, { requestContents: 5 });
  assert.deepEqual(run.backlog, []);
  assert.equal(log.filter((name) => name === "toolExecutions").length, 1);
});
