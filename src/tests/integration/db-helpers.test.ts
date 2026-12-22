import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { isForeignKeyViolation, isNoRows, isSerializationFailure, isUniqueViolation, violatedConstraint } from "@/lib/db/errors";
import { containsPattern } from "@/lib/db/like";
import { rollups } from "@/lib/db/rollups";
import { arrays, atomic, dates } from "@/lib/db/sql";
import { withSerializableRetry } from "@/lib/db/serializable";
import { closeDatabase, uniqueName } from "./support/database";

afterAll(closeDatabase);

const ZERO_CACHE = {
  responseCacheHits: 0,
  responseCacheSemanticHits: 0,
  responseCacheMisses: 0,
  responseCacheSavedTokens: 0,
  responseCacheSavedCost: 0,
  responseCacheLookupCost: 0,
};

test("increment adds to decimal and integer columns atomically and keeps other rows", async () => {
  const org = await db.orm.public.Organization.create({ alias: uniqueName("org"), spend: "1.25" });
  const other = await db.orm.public.Organization.create({ alias: uniqueName("org") });
  await Promise.all(Array.from({ length: 20 }, () => atomic.increment(db, "Organization", { id: org.id }, { spend: "0.1" })));
  const row = await db.orm.public.Organization.where({ id: org.id }).firstOrThrow();
  assert.equal(row.spend, "3.2500000000");
  const untouched = await db.orm.public.Organization.where({ id: other.id }).firstOrThrow();
  assert.equal(untouched.spend, "0.0000000000");
  assert.equal(await atomic.increment(db, "Organization", { id: "missing" }, { spend: 1 }), 0);
});

test("increment sets values, touches updatedAt, and matches null", async () => {
  const name = uniqueName("provider");
  const provider = await db.orm.public.ProviderConnection.create({ name, kind: "openai" } as never);
  await db.orm.public.ProviderLimitSnapshot.create({ providerId: provider.id, version: 1 } as never);
  const before = await db.orm.public.ProviderLimitSnapshot.where({ providerId: provider.id }).firstOrThrow();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const changed = await atomic.increment(
    db,
    "ProviderLimitSnapshot",
    { providerId: provider.id, leaseUntil: null },
    { version: 1, failures: 2 },
    { resets: { at: 1 }, resetsAt: new Date(0), error: "x" },
  );
  assert.equal(changed, 1);
  const after = await db.orm.public.ProviderLimitSnapshot.where({ providerId: provider.id }).firstOrThrow();
  assert.equal(after.version, 2);
  assert.equal(after.failures, 2);
  assert.deepEqual(after.resets, { at: 1 });
  assert.equal(after.resetsAt?.getTime(), 0);
  assert.ok(after.updatedAt.getTime() > before.updatedAt.getTime());
  const rows = await atomic.incrementReturning(db, "ProviderLimitSnapshot", { providerId: provider.id }, { version: 1 }, { resets: null }, [
    "version",
    "resets",
  ]);
  assert.deepEqual(rows, [{ version: 3, resets: null }]);
});

test("upsertIncrement creates once and then adds", async () => {
  const name = uniqueName("provider");
  const provider = await db.orm.public.ProviderConnection.create({ name, kind: "openai" } as never);
  const first = await atomic.upsertIncrement(db, "ProviderLimitSnapshot", {
    create: { providerId: provider.id, version: 0 } as never,
    conflictOn: { providerId: provider.id },
    set: { error: "again" },
    add: { version: 1 },
  });
  const second = await atomic.upsertIncrement(db, "ProviderLimitSnapshot", {
    create: { providerId: provider.id, version: 0 } as never,
    conflictOn: { providerId: provider.id },
    set: { error: "again" },
    add: { version: 1 },
  });
  assert.deepEqual([first, second], ["created", "updated"]);
  const row = await db.orm.public.ProviderLimitSnapshot.where({ providerId: provider.id }).firstOrThrow();
  assert.equal(row.version, 1);
  assert.equal(row.error, "again");
});

test("array filters match inside ORM where callbacks", async () => {
  const alias = uniqueName("group");
  try {
    await db.orm.public.ModelGroup.create({ alias, extraNames: ["a-1", "b-2"] } as never);
    await db.orm.public.ModelGroup.create({ alias: `${alias}-empty` } as never);
    const has = await db.orm.public.ModelGroup.where((g, { fns }) => fns.and(arrays.has(fns, g.extraNames, "a-1"), g.alias.like(`${alias}%`)))
      .select("alias")
      .all();
    assert.deepEqual(
      has.map((row) => row.alias),
      [alias],
    );
    const some = await db.orm.public.ModelGroup.where((g, { fns }) =>
      fns.and(arrays.hasSome(fns, g.extraNames, ["zz", "b-2"]), g.alias.like(`${alias}%`)),
    )
      .select("alias")
      .all();
    assert.deepEqual(
      some.map((row) => row.alias),
      [alias],
    );
    const none = await db.orm.public.ModelGroup.where((g, { fns }) => arrays.hasSome(fns, g.extraNames, [])).all();
    assert.equal(none.length, 0);
    const empty = await db.orm.public.ModelGroup.where((g, { fns }) => fns.and(arrays.isEmpty(fns, g.extraNames), g.alias.like(`${alias}%`)))
      .select("alias")
      .all();
    assert.deepEqual(
      empty.map((row) => row.alias),
      [`${alias}-empty`],
    );
    const filled = await db.orm.public.ModelGroup.where((g, { fns }) => fns.and(arrays.isNotEmpty(fns, g.extraNames), g.alias.like(`${alias}%`)))
      .select("alias")
      .all();
    assert.deepEqual(
      filled.map((row) => row.alias),
      [alias],
    );
    const escaped = await db.orm.public.ModelGroup.where((g) => g.alias.like(containsPattern("%"))).all();
    assert.equal(escaped.length, 0);
  } finally {
    await db.orm.public.ModelGroup.where((g) => g.alias.like(`${alias}%`)).deleteAndCount();
  }
});

test("the UTC day of a timestamp ignores the time zone of the database session", async () => {
  const providerId = uniqueName("provider");
  const moments = ["2026-12-01T00:00:00.000Z", "2026-12-01T23:59:59.999Z", "2026-12-02T00:00:00.000Z"];
  try {
    await db.orm.public.RequestLog.createAndCount(moments.map((moment) => ({ providerId, createdAt: new Date(moment) })));
    for (const zone of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles"]) {
      const rows = await db.transaction(async (tx) => {
        await tx.execute(tx.raw.sql`SELECT set_config('TimeZone', ${zone}, true)`.affectedCount().build());
        return tx.query(
          tx.sql.public.RequestLog.select("day", (log, fns) => dates.utcDay(fns, log.createdAt))
            .select("requests", (_log, fns) => fns.count())
            .where((log, fns) => fns.eq(log.providerId, providerId))
            .groupBy("day")
            .orderBy("day")
            .build(),
        );
      });
      assert.deepEqual(
        rows,
        [
          { day: "2026-12-01", requests: 2 },
          { day: "2026-12-02", requests: 1 },
        ],
        zone,
      );
    }
  } finally {
    await db.orm.public.RequestLog.where({ providerId }).deleteAndCount();
  }
});

test("usage rollups insert once and add on conflict", async () => {
  const slice = { day: "2026-12-01", keyId: uniqueName("key"), teamId: "", orgId: "", projectId: "", memberId: "", userId: "", model: "m" };
  const usage = {
    requests: 1,
    errors: 0,
    rateLimited: 1,
    latencyMs: 20,
    promptTokens: 10,
    completionTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: "0.5",
    purchaseCost: 0.25,
    cacheSavings: 0,
  };
  await Promise.all(Array.from({ length: 5 }, () => rollups.addUsageDaily(db, slice, { ...usage, ...ZERO_CACHE, responseCacheHits: 1 })));
  const row = await db.orm.public.UsageDaily.where({ keyId: slice.keyId }).firstOrThrow();
  assert.equal(row.requests, 5);
  assert.equal(row.rateLimited, 5);
  assert.equal(row.promptTokens, BigInt(50));
  assert.equal(row.cost, "2.5000000000");
  assert.equal(row.purchaseCost, "1.2500000000");
  assert.equal(row.responseCacheHits, 5);
  assert.equal(row.day, "2026-12-01");
  await rollups.addUsageLabelDaily(db, { ...slice, label: "team", value: "a" }, usage);
  await rollups.addUsageLabelDaily(db, { ...slice, label: "team", value: "a" }, usage);
  const label = await db.orm.public.UsageLabelDaily.where({ keyId: slice.keyId, label: "team" }).firstOrThrow();
  assert.equal(label.requests, 2);
  assert.equal(label.cost, "1.0000000000");
});

test("database errors are recognized by SQL state", async () => {
  const key = uniqueName("setting");
  await db.orm.public.Setting.create({ key, value: "1" });
  const duplicate = await db.orm.public.Setting.create({ key, value: "2" }).catch((error: unknown) => error);
  assert.equal(isUniqueViolation(duplicate), true);
  assert.equal(isUniqueViolation(duplicate, "Setting_pkey"), true);
  assert.equal(violatedConstraint(duplicate), "Setting_pkey");
  const missingParent = await db.orm.public.ProviderLimitSnapshot.create({ providerId: uniqueName("none") } as never).catch(
    (error: unknown) => error,
  );
  assert.equal(isForeignKeyViolation(missingParent), true);
  const noRow = await db.orm.public.Setting.where({ key: uniqueName("none") })
    .firstOrThrow()
    .catch((error: unknown) => error);
  assert.equal(isNoRows(noRow), true);
  assert.equal(isSerializationFailure(noRow), false);
});

test("serializable retry runs the work in one transaction", async () => {
  const key = uniqueName("setting");
  const value = await withSerializableRetry(async (tx) => {
    await tx.orm.public.Setting.create({ key, value: "tx" });
    return (await tx.orm.public.Setting.where({ key }).firstOrThrow()).value;
  });
  assert.equal(value, "tx");
});
