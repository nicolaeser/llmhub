import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import { Pool } from "pg";
import postgres from "@prisma/orm-postgres/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract } from "@/generated/prisma/contract";
import contractJson from "@/generated/prisma/contract.json";
import { money } from "@/lib/utils/money";
import type { Principal } from "@/types/gateway";

const DAY_MS = 86_400_000;

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const db = postgres({ contract: contractFromJson<Contract>(contractJson), pg: pool });
let afterUserRead: ((id: string) => Promise<void>) | null = null;

type Method = (...args: unknown[]) => unknown;

function watchedUsers(collection: object): unknown {
  return new Proxy(collection, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      const method = value as Method;
      if (prop === "first") {
        return async (...args: unknown[]) => {
          const row = (await method.apply(target, args)) as { id: string } | null;
          if (row && afterUserRead) await afterUserRead(row.id);
          return row;
        };
      }
      return (...args: unknown[]) => {
        const result = method.apply(target, args);
        return result && typeof result === "object" && !("then" in result) ? watchedUsers(result) : result;
      };
    },
  });
}

function bound(target: object, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop);
  return typeof value === "function" ? (value as Method).bind(target) : value;
}

const models = new Proxy(db.orm.public, {
  get: (target, prop) => (prop === "User" ? watchedUsers(Reflect.get(target, prop) as object) : Reflect.get(target, prop)),
});
const orm = new Proxy(db.orm, { get: (target, prop) => (prop === "public" ? models : bound(target, prop)) });

Object.assign(globalThis, {
  pool,
  db: new Proxy(db, { get: (target, prop) => (prop === "orm" ? orm : bound(target, prop)) }),
});

afterAll(async () => {
  const { closeDatabase } = await import("./support/database");
  await closeDatabase();
});

test("a period reset only lands while the row still holds the reset time it read", async () => {
  const { assertBudget } = await import("@/lib/gateway/billing/billing");
  const { createUser } = await import("./support/database");
  const user = await createUser();
  const principal: Principal = {
    actor: user.id,
    userId: user.id,
    memberId: "",
    teamId: "",
    orgId: "",
    models: [],
    routeLimits: {},
  };
  const elapsed = { maxBudget: "100", spend: "90", budgetDuration: "1d", spendResetAt: new Date(Date.now() - 2 * DAY_MS) };
  const users = db.orm.public.User;
  try {
    await users.where({ id: user.id }).update(elapsed);
    const otherReset = new Date(Date.now() - 1_000);
    afterUserRead = async (id) => {
      if (id !== user.id) return;
      afterUserRead = null;
      await users.where({ id }).update({ spend: "3", spendResetAt: otherReset });
    };
    assert.deepEqual(await assertBudget(principal), { cap: { limit: 100, budget: "user" }, ceilings: [] });
    const kept = await users.where({ id: user.id }).firstOrThrow();
    assert.equal(money(kept.spend), 3);
    assert.equal(kept.spendResetAt?.getTime(), otherReset.getTime());

    await users.where({ id: user.id }).update(elapsed);
    const started = Date.now();
    await Promise.all([assertBudget(principal), assertBudget(principal), assertBudget(principal)]);
    const reset = await users.where({ id: user.id }).firstOrThrow();
    assert.equal(money(reset.spend), 0);
    assert.ok((reset.spendResetAt?.getTime() ?? 0) >= started);
  } finally {
    afterUserRead = null;
    await users.where({ id: user.id }).delete();
  }
});
