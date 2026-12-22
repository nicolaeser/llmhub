import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, afterEach, beforeEach } from "bun:test";
import { spyDuringTest } from "./support/test-spies";
import { Queue } from "bullmq";
import type { WebhookJobData } from "@/types/jobs";
import { recordedDb } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";

type Row = Record<string, unknown>;

let enterprise: Row = {};

recordedDb.base = {
  Setting: {
    first: (call) => (matchesWhere({ key: "enterprise" }, call.where) ? { key: "enterprise", value: JSON.stringify(enterprise) } : null),
    createAndCount: (call) => (call.data as Row[]).filter((row) => row.key !== "model_catalog_lock").length,
  },
};
process.env.REDIS_URL = "redis://127.0.0.1:9";
delete process.env.SMTP_URL;

const realFetch = globalThis.fetch;
let delivered: { url: string; headers: Record<string, string>; body: string }[] = [];

beforeEach(() => {
  recordedDb.reset();
  enterprise = {};
  delivered = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    delivered.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? ""),
    });
    return new Response("ok");
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const HOOK = { id: "ops", url: "https://hooks.example.test/ops", secret: "whsec-ops-signing", events: ["budget_threshold"] };

function audits(action: string): Row[] {
  return recordedDb
    .called("GatewayAuditLog", "create")
    .filter((call) => (call.data as Row).action === action)
    .map((call) => JSON.parse(String((call.data as Row).afterJson)));
}

test("the processors are the maintenance sweep, the model sync, webhook and push delivery, the compliance archive, and the backup", async () => {
  const processors = await import("@/lib/jobs/processors");
  assert.deepEqual(Object.keys(processors).sort(), [
    "processArchive",
    "processBackup",
    "processMaintenance",
    "processModelSync",
    "processPush",
    "processWebhook",
  ]);
});

test("processMaintenance runs the sweep, which runs budget alerts once", async () => {
  const { processMaintenance } = await import("@/lib/jobs/processors");
  await processMaintenance();
  for (const model of ["Session", "PasswordResetToken", "LoginAttempt", "TempBudget"]) {
    assert.ok(recordedDb.called(model, "deleteAndCount").length, model);
  }
  const budgetPasses = recordedDb
    .called("Project", "all")
    .filter((call) => call.steps.some((step) => step.method === "select" && step.args.includes("alias")));
  assert.equal(budgetPasses.length, 1);
});

test("processModelSync runs the catalog sync behind its lock", async () => {
  const { processModelSync } = await import("@/lib/jobs/processors");
  await processModelSync({ data: {} } as Parameters<typeof processModelSync>[0]);
  const settings = recordedDb.called("Setting");
  assert.deepEqual(
    settings.slice(0, 2).map((call) => [call.method, (call.where[0] as Row | undefined)?.key ?? (call.data as Row[])[0]?.key]),
    [
      ["first", "model_catalog_state"],
      ["createAndCount", "model_catalog_lock"],
    ],
  );
  assert.equal(recordedDb.called("ProviderConnection").length, 0);
});

test("a provider task that meets a running refresh waits in the queue instead of failing", async () => {
  const { DelayedError } = await import("bullmq");
  const { processModelSync } = await import("@/lib/jobs/processors");
  const { CATALOG_BUSY_DELAY_MS } = await import("@/lib/gateway/catalog/catalog-tasks");
  const delays: { until: number; token?: string }[] = [];
  const job = {
    data: { task: "provider", providerId: "p1" },
    moveToDelayed: async (until: number, token?: string) => {
      delays.push({ until, token });
    },
  } as unknown as Parameters<typeof processModelSync>[0];
  const started = Date.now();
  await assert.rejects(processModelSync(job, "token-1"), (err) => err instanceof DelayedError);
  assert.equal(delays.length, 1);
  assert.equal(delays[0]?.token, "token-1");
  assert.ok(delays[0]!.until >= started + CATALOG_BUSY_DELAY_MS);
});

test("processWebhook delivers the queued alert and counts BullMQ attempts", async () => {
  const { processWebhook } = await import("@/lib/jobs/processors");
  enterprise = { alert_webhooks: [HOOK] };
  const data: WebhookJobData = { id: "alert_1", webhookId: "ops", event: "budget_threshold", message: "team crossed 80%" };
  await processWebhook({ data, attemptsMade: 2 } as Parameters<typeof processWebhook>[0]);
  assert.deepEqual(
    delivered.map((call) => call.url),
    [HOOK.url],
  );
  assert.deepEqual(
    audits("alert_delivered").map((after) => [after.webhook, after.attempts]),
    [["ops", 3]],
  );
});

test("consumers attach BullMQ workers for the maintenance, models, webhooks, push, archive, and backup queues", async () => {
  spyDuringTest(console, "error").mockImplementation(() => {});
  const { buildQueueWorkers } = await import("@/worker/consumers");
  const { QUEUE_NAMES } = await import("@/lib/jobs/queues");
  const workers = buildQueueWorkers();
  try {
    assert.deepEqual(
      workers.map((worker) => worker.name),
      [QUEUE_NAMES.maintenance, QUEUE_NAMES.models, QUEUE_NAMES.webhooks, QUEUE_NAMES.push, QUEUE_NAMES.archive, QUEUE_NAMES.backup],
    );
  } finally {
    await Promise.all(workers.map((worker) => worker.close(true)));
  }
});

test("schedules upsert exactly the maintenance, model sync, archive, and backup schedulers", async () => {
  spyDuringTest(console, "error").mockImplementation(() => {});
  const schedulers: unknown[][] = [];
  const added: unknown[][] = [];
  spyDuringTest(Queue.prototype, "upsertJobScheduler").mockImplementation(async function (this: Queue, ...args: unknown[]) {
    schedulers.push([this.name, ...args]);
    return undefined as never;
  });
  spyDuringTest(Queue.prototype, "add").mockImplementation(async function (this: Queue, ...args: unknown[]) {
    added.push([this.name, ...args]);
    return undefined as never;
  });
  const { registerWorkerSchedules } = await import("@/worker/schedules");
  const { QUEUE_NAMES, closeQueues } = await import("@/lib/jobs/queues");
  try {
    await registerWorkerSchedules();
    assert.deepEqual(schedulers, [
      [QUEUE_NAMES.maintenance, QUEUE_NAMES.maintenance, { every: 60_000 }, { name: QUEUE_NAMES.maintenance, data: {} }],
      [QUEUE_NAMES.models, QUEUE_NAMES.models, { every: 7_200_000 }, { name: QUEUE_NAMES.models, data: {} }],
      [QUEUE_NAMES.archive, QUEUE_NAMES.archive, { every: 300_000 }, { name: QUEUE_NAMES.archive, data: {} }],
      [QUEUE_NAMES.backup, QUEUE_NAMES.backup, { every: 300_000 }, { name: QUEUE_NAMES.backup, data: {}, opts: { attempts: 1 } }],
    ]);
    assert.deepEqual(
      added.map((call) => call.slice(0, 2)),
      [[QUEUE_NAMES.models, QUEUE_NAMES.models]],
    );
  } finally {
    await closeQueues();
  }
});

test("fireAlert enqueues signed webhooks without secrets when jobs are enabled", async () => {
  spyDuringTest(console, "error").mockImplementation(() => {});
  const jobs: { queue: string; name: string; data: WebhookJobData }[] = [];
  spyDuringTest(Queue.prototype, "add").mockImplementation(async function (this: Queue, name: string, data: WebhookJobData) {
    jobs.push({ queue: this.name, name, data });
    return undefined as never;
  });
  const { deliverWebhook, fireAlert } = await import("@/lib/alerts/notify");
  const { QUEUE_NAMES, closeQueues } = await import("@/lib/jobs/queues");
  enterprise = { alert_webhooks: [HOOK] };
  try {
    await fireAlert("budget_threshold", "team crossed 80%");
    assert.equal(delivered.length, 0);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].queue, QUEUE_NAMES.webhooks);
    assert.deepEqual(Object.keys(jobs[0].data).sort(), ["event", "id", "message", "webhookId"]);
    assert.equal(JSON.stringify(jobs[0]).includes(HOOK.secret), false);
    assert.equal(JSON.stringify(jobs[0]).includes(HOOK.url), false);

    await deliverWebhook(jobs[0].data);
    assert.equal(delivered.length, 1);
    const { headers, body } = delivered[0];
    const signature = createHmac("sha256", HOOK.secret).update(`${headers["X-LLMHub-Timestamp"]}.${body}`).digest("hex");
    assert.equal(headers["X-LLMHub-Signature"], `sha256=${signature}`);
    assert.equal(
      Object.keys(headers).some((name) => name.toLowerCase() === "authorization"),
      false,
    );
    assert.equal(JSON.stringify(headers).includes(HOOK.secret), false);
    assert.equal(body.includes(HOOK.secret), false);
  } finally {
    await closeQueues();
  }
});
