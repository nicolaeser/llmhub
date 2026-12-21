import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { backfillContentSizes, contentStorage, maintainContentStorage } from "@/lib/gateway/request-logs/content-storage";
import { contentMaxBytes, contentSizeBytes, utcDayStart } from "@/lib/gateway/request-logs/content-size";
import { contentStoragePolicy, runRetentionSweep } from "@/worker/retention-sweep";
import { normalizeEnterprise } from "@/lib/settings/enterprise";
import { SERIALIZABLE } from "@/lib/db/prisma";

const now = new Date("2026-12-10T12:00:00Z");
const cutoff = utcDayStart(now);
const old = new Date("2026-12-08T00:00:00Z");

function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function measuring(call: DbCall): boolean {
  return call.where.some((clause) => clause !== null && typeof clause === "object" && "sizeBytes" in clause);
}

function setup(pendingRows = 0) {
  recordedDb.reset({
    Setting: { createAndCount: () => 1 },
    RequestLogContent: {
      aggregate: (call) => ("rows" in (call.data as object) ? { rows: pendingRows } : { sizeBytes: 100 }),
      all: () => [],
    },
  });
}

function compositeKeys(cutoffAt: Date, keys: { logId: string; createdAt: Date }[]) {
  return plain([
    {
      fn: "and",
      args: [
        { field: "createdAt", op: "lt", args: [cutoffAt] },
        {
          fn: "or",
          args: keys.map((key) => ({
            fn: "and",
            args: [
              { field: "logId", op: "eq", args: [key.logId] },
              { field: "createdAt", op: "eq", args: [key.createdAt] },
            ],
          })),
        },
      ],
    },
  ]);
}

test("logical bytes count UTF8 JSON, escaping and both payloads independent of object ordering", () => {
  const request = { longer: "ä😀\n", a: [true, 2] };
  const reordered = { a: [true, 2], longer: "ä😀\n" };
  assert.equal(contentSizeBytes(request, { ok: true }), Buffer.byteLength(JSON.stringify(request) + '{"ok":true}'));
  assert.equal(contentSizeBytes(request, null), contentSizeBytes(reordered, undefined));
  assert.equal(contentSizeBytes(null, undefined), 0);
  assert.equal(contentMaxBytes(2), 2 * 1024 ** 3);
  assert.equal(contentMaxBytes(Number.NaN), 0);
});

test("storage reports measured logical bytes and pending rows", async () => {
  setup(3);
  assert.deepEqual(await contentStorage(), { contentBytes: 100, pendingRows: 3 });
});

test("backfill is bounded, updates size only, and matches the composite key", async () => {
  setup();
  recordedDb.handlers.RequestLogContent.all = () =>
    Array.from({ length: 25 }, (_, i) => ({ logId: String(i), createdAt: old, request: { a: "ä" }, response: null }));
  recordedDb.handlers.RequestLogContent.updateAndCount = () => 1;
  assert.equal(await backfillContentSizes(), 1_000);
  assert.equal(recordedDb.called("RequestLogContent", "all").length, 40);
  const [update] = recordedDb.called("RequestLogContent", "updateAndCount");
  assert.deepEqual(update.where, [{ logId: "0", createdAt: old, sizeBytes: null }]);
  assert.deepEqual(update.data, { sizeBytes: contentSizeBytes({ a: "ä" }, null) });
  recordedDb.calls.length = 0;
  assert.equal(await backfillContentSizes(0), 0);
  assert.equal(recordedDb.calls.length, 0);
});

test("pending measurements, disabled cap, archive hold all, and another replica's lease prevent cap deletion", async () => {
  for (const policy of [
    { now, cutoff, maxBytes: 1 },
    { now, cutoff, maxBytes: 0 },
    { now, cutoff: null, maxBytes: 1 },
  ]) {
    setup(1);
    assert.equal(await maintainContentStorage(policy), 0);
    assert.equal(recordedDb.called("RequestLogContent", "deleteAndCount").length, 0);
  }
  setup();
  recordedDb.handlers.Setting.createAndCount = () => 0;
  assert.equal(await maintainContentStorage({ now, cutoff, maxBytes: 1 }), 0);
  assert.equal(recordedDb.called("RequestLogContent").length, 0);
});

test("cap deletes only enough oldest content using composite keys and a cutoff no later than today", async () => {
  setup();
  recordedDb.handlers.RequestLogContent.all = (call) =>
    measuring(call)
      ? []
      : [
          { logId: "same", createdAt: old, sizeBytes: 60 },
          { logId: "next", createdAt: new Date(old.getTime() + 1), sizeBytes: 30 },
        ];
  recordedDb.handlers.RequestLogContent.deleteAndCount = () => 1;
  assert.equal(await maintainContentStorage({ now, cutoff: new Date("2030-01-01"), maxBytes: 50 }), 1);
  assert.deepEqual(
    plain(recordedDb.called("RequestLogContent", "deleteAndCount")[0].where),
    compositeKeys(cutoff, [{ logId: "same", createdAt: old }]),
  );
  assert.deepEqual(recordedDb.transactions, [{ ...SERIALIZABLE, timeout: 5_000 }]);
  assert.equal(recordedDb.called("RequestLog").length, 0);
});

test("size policy keeps today and archive-held content, with an explicit null holding everything", () => {
  const enterprise = normalizeEnterprise({ content_max_gb: 2, content_retention_days: 7 });
  assert.deepEqual(contentStoragePolicy(enterprise, now), { now, cutoff, maxBytes: 2 * 1024 ** 3 });
  assert.equal(contentStoragePolicy(enterprise, now, { requestContents: null }).cutoff, null);
  assert.deepEqual(contentStoragePolicy(enterprise, now, { requestContents: old }).cutoff, old);
});

test("age retention uses the composite key and eligible cutoff and explicit null holds stop deletion", async () => {
  setup();
  recordedDb.handlers.RequestLogContent.all = () => [{ logId: "same", createdAt: old }];
  recordedDb.handlers.RequestLogContent.deleteAndCount = () => 1;
  const enterprise = normalizeEnterprise({ content_retention_days: 1, log_retention_days: 0, security_retention_days: 0 });
  await runRetentionSweep(enterprise, now, { chunk: 25 });
  assert.deepEqual(
    plain(recordedDb.called("RequestLogContent", "deleteAndCount")[0].where),
    compositeKeys(new Date(now.getTime() - 86_400_000), [{ logId: "same", createdAt: old }]),
  );
  setup();
  await runRetentionSweep(enterprise, now, { holds: { requestContents: null, toolExecutions: null } });
  assert.equal(recordedDb.called("RequestLogContent").length, 0);
});
