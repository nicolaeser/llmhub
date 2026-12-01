import "./support/recorded-db";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { recordedDb } from "./support/recorded-db";
import db from "@/lib/db/prisma";
import { arrays, atomic } from "@/lib/db/sql";
import { rollups } from "@/lib/db/rollups";

beforeEach(() => recordedDb.reset());

test("records ORM chains with evaluated filters, ordering, and terminals", async () => {
  recordedDb.reset({ VirtualKey: { all: () => [{ id: "k1" }] } });
  const rows = await db.orm.public.VirtualKey.where({ orgId: "o1" })
    .where((key, { fns }) => fns.or(key.keyAlias.eq("a"), arrays.has(fns, key.accountIds, "acc")))
    .select("id")
    .orderBy((key) => key.createdAt.desc())
    .limit(5)
    .all();
  assert.deepEqual(rows, [{ id: "k1" }]);
  const [call] = recordedDb.called("VirtualKey", "all");
  assert.deepEqual(call.where[0], { orgId: "o1" });
  assert.deepEqual(JSON.parse(JSON.stringify(call.where[1])), {
    fn: "or",
    args: [
      { field: "keyAlias", op: "eq", args: ["a"] },
      { field: "accountIds", op: "has", args: ["acc"] },
    ],
  });
  assert.deepEqual(
    call.steps.map((step) => step.method),
    ["where", "where", "select", "orderBy", "limit"],
  );
});

test("records writes, aggregates, transactions, and atomic helpers", async () => {
  await db.transaction(async (tx) => {
    await tx.orm.public.Setting.create({ key: "k", value: "v" });
    await atomic.increment(tx, "Organization", { id: "o1" }, { spend: "0.5" });
  });
  const counted = await db.orm.public.Setting.where({ key: "k" }).aggregate((agg) => ({ total: agg.count() }));
  assert.deepEqual(counted, { total: 0 });
  assert.equal(recordedDb.transactions.length, 1);
  assert.deepEqual(recordedDb.called("Setting", "create")[0].data, { key: "k", value: "v" });
  assert.deepEqual(recordedDb.called("Organization", "increment")[0].args, [{ id: "o1" }, { spend: "0.5" }]);
  await rollups.addUsageDaily(db, { day: "2026-12-01", keyId: "", teamId: "", orgId: "", projectId: "", memberId: "", userId: "", model: "m" }, {} as never);
  assert.equal(recordedDb.called("UsageDaily", "add").length, 1);
  await assert.rejects(db.orm.public.Setting.where({ key: "missing" }).firstOrThrow(), { code: "RUNTIME.NO_ROWS" });
});
