import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import pg from "pg";

type QueryCallback = (error: unknown, result?: unknown) => void;

const driverQuery = pg.Client.prototype.query as unknown as (this: pg.Client, ...args: unknown[]) => unknown;
const inFlight = new WeakMap<pg.Client, number>();
const probe = { calls: 0, overlaps: 0 };

function track(client: pg.Client): () => void {
  const running = inFlight.get(client) ?? 0;
  probe.calls += 1;
  if (running > 0) probe.overlaps += 1;
  inFlight.set(client, running + 1);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    inFlight.set(client, (inFlight.get(client) ?? 1) - 1);
  };
}

pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const finish = track(this);
  const callbackIndex = args.findIndex((arg, index) => index > 0 && typeof arg === "function");
  if (callbackIndex > 0) {
    const callback = args[callbackIndex] as QueryCallback;
    args[callbackIndex] = (error: unknown, result: unknown) => {
      finish();
      callback(error, result);
    };
  }
  try {
    const result = driverQuery.apply(this, args);
    if (callbackIndex < 0 && result instanceof Promise) result.then(finish, finish);
    else if (callbackIndex < 0) finish();
    return result;
  } catch (error) {
    finish();
    throw error;
  }
} as unknown as pg.Client["query"];

afterAll(async () => {
  const { closeDatabase } = await import("./support/database");
  await closeDatabase();
});

function resetProbe() {
  probe.calls = 0;
  probe.overlaps = 0;
}

type Fixtures = typeof import("./support/fixtures");
type Queryable = import("@/lib/db/prisma").Queryable;

function loadOrganization(q: Queryable, id: string) {
  return q.orm.public.Organization.select("id")
    .include("teams", (teams) =>
      teams
        .select("id")
        .include("projects", (projects) => projects.select("id"))
        .include("members", (members) => members.select("id")),
    )
    .include("projects", (projects) => projects.select("id"))
    .include("members", (members) => members.select("id"))
    .include("users", (users) => users.select("id"))
    .include("keys", (keys) => keys.select("id"))
    .where({ id })
    .first();
}

async function seedOrganization(data: InstanceType<Fixtures["TestData"]>) {
  const org = await data.org();
  const team = await data.team(org.id);
  const project = await data.project(org.id, team.id);
  const member = await data.member(org.id, team.id);
  const user = await data.user({ orgId: org.id });
  const expected = {
    id: org.id,
    teams: [{ id: team.id, projects: [{ id: project.id }], members: [{ id: member.id }] }],
    projects: [{ id: project.id }],
    members: [{ id: member.id }],
    users: [{ id: user.id }],
    keys: [],
  };
  return { org, expected };
}

test("a transaction that loads several relations at once sends one query at a time on its connection", async () => {
  const { default: db } = await import("@/lib/db/prisma");
  const { withSerializableRetry } = await import("@/lib/db/serializable");
  const { TestData } = await import("./support/fixtures");
  const data = new TestData();
  try {
    const { org, expected } = await seedOrganization(data);
    resetProbe();
    const interactive = await db.transaction((tx) =>
      Promise.all([loadOrganization(tx, org.id), loadOrganization(tx, org.id), loadOrganization(tx, org.id)]),
    );
    const serializable = await withSerializableRetry((tx) => loadOrganization(tx, org.id));
    assert.deepEqual(interactive, [expected, expected, expected]);
    assert.deepEqual(serializable, expected);
    assert.ok(probe.calls > 4);
    assert.equal(probe.overlaps, 0);
  } finally {
    await data.cleanup();
  }
});

test("a transaction that fails after loading relations rolls back and later transactions still run", async () => {
  const { default: db } = await import("@/lib/db/prisma");
  const { isUniqueViolation } = await import("@/lib/db/errors");
  const { TestData } = await import("./support/fixtures");
  const data = new TestData();
  try {
    const { org, expected } = await seedOrganization(data);
    resetProbe();
    await assert.rejects(
      db.transaction(async (tx) => {
        const loaded = await loadOrganization(tx, org.id);
        assert.deepEqual(loaded, expected);
        await tx.orm.public.Team.create({ alias: `${org.alias}-rolled-back`, orgId: org.id });
        await tx.orm.public.Organization.create({ id: org.id, alias: org.alias });
      }),
      (error: unknown) => isUniqueViolation(error, "Organization_pkey"),
    );
    const attempts = await Promise.all(Array.from({ length: 3 }, () => db.transaction((tx) => loadOrganization(tx, org.id))));
    assert.deepEqual(attempts, [expected, expected, expected]);
    const rolledBack = await db.orm.public.Team.where({ alias: `${org.alias}-rolled-back` }).aggregate((aggregate) => ({
      teams: aggregate.count(),
    }));
    assert.equal(rolledBack.teams, 0);
    assert.equal(probe.overlaps, 0);
  } finally {
    await data.cleanup();
  }
});
