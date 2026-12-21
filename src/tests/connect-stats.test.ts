import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { CONNECT_STATS_TOP_MODELS, connectStatsPeriod, connectStatsSide, rankSlices, type ConnectStatsRecord } from "@/lib/connect/stats-shape";
import { connectStatsQuerySchema } from "@/schemas/app/connect";
import { connectStatsSchema } from "@/schemas/connect";

const NOW = new Date("2026-03-02T00:00:00.000Z");
const UNKNOWN = { errors: null, rateLimited: null };

function record(day: string, connectionId: string, fields: Partial<ConnectStatsRecord> = {}): ConnectStatsRecord {
  return {
    day,
    connectionId,
    requests: 1,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cost: 0,
    latencyMs: 0,
    ...fields,
  };
}

function slice(id: string, requests: number, fields: { tokens?: number; cost?: number } = {}) {
  return { id, requests, tokens: 0, cost: 0, ...fields };
}

test("the period ends today in UTC and never reaches behind the retention", () => {
  const week = connectStatsPeriod(7, 0, NOW);
  assert.deepEqual(
    [week.from, week.to, week.days, week.calendar],
    ["2026-02-24", "2026-03-02", 7, ["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]],
  );
  const lastMoment = connectStatsPeriod(7, 0, new Date("2026-03-02T23:59:59.999Z"));
  assert.deepEqual(lastMoment, week);
  const days = (range: number, retention: number) => connectStatsPeriod(range, retention, NOW).days;
  assert.deepEqual([days(30, 7), days(7, 30), days(90, 0), days(90, -1), days(30, 1), days(30, 7.9), days(30, 0.5)], [7, 7, 90, 90, 1, 7, 1]);
  const single = connectStatsPeriod(30, 1, NOW);
  assert.deepEqual([single.from, single.to, single.calendar], ["2026-03-02", "2026-03-02", ["2026-03-02"]]);
});

test("a side without any use has every day, every connection, and no average", () => {
  const side = connectStatsSide(connectStatsPeriod(30, 0, NOW), UNKNOWN, ["b", "a"]);
  assert.equal(side.daily.length, 30);
  assert.deepEqual([side.daily[0]?.day, side.daily.at(-1)?.day], [side.from, side.to]);
  assert.equal(
    side.daily.every((day) => day.requests === 0 && day.tokens === 0 && day.cost === 0),
    true,
  );
  assert.deepEqual(side.connections, [slice("a", 0), slice("b", 0)]);
  assert.deepEqual([side.models, side.otherModels], [[], null]);
  assert.deepEqual(side.totals, {
    requests: 0,
    errors: null,
    rateLimited: null,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cost: 0,
    avgLatencyMs: null,
  });
  assert.deepEqual(Object.keys(side).sort(), ["connections", "daily", "days", "from", "models", "otherModels", "to", "totals"]);
});

test("records add up per day, per connection, and in total", () => {
  const side = connectStatsSide(
    connectStatsPeriod(7, 0, NOW),
    { errors: 2, rateLimited: 1 },
    ["quiet", "busy", "idle"],
    [
      record("2026-03-01", "busy", { requests: 3, promptTokens: 30, completionTokens: 5, cost: 0.5, latencyMs: 900 }),
      record("2026-03-01", "quiet", { requests: 1, promptTokens: 10, completionTokens: 1, cacheReadTokens: 8, cost: 0.25, latencyMs: 100 }),
      record("2026-03-02", "busy", { requests: 2, promptTokens: 4, completionTokens: 2, cost: 0.125, latencyMs: 501 }),
    ],
  );
  assert.deepEqual(side.totals, {
    requests: 6,
    errors: 2,
    rateLimited: 1,
    promptTokens: 44,
    completionTokens: 8,
    cacheReadTokens: 8,
    cost: 0.875,
    avgLatencyMs: 250,
  });
  assert.deepEqual(side.daily.slice(-3), [
    { day: "2026-02-28", requests: 0, tokens: 0, cost: 0 },
    { day: "2026-03-01", requests: 4, tokens: 46, cost: 0.75 },
    { day: "2026-03-02", requests: 2, tokens: 6, cost: 0.125 },
  ]);
  assert.deepEqual(side.connections, [
    slice("busy", 5, { tokens: 41, cost: 0.625 }),
    slice("quiet", 1, { tokens: 11, cost: 0.25 }),
    slice("idle", 0),
  ]);
});

test("ranking merges rows of one id and breaks ties by id, whatever the input order", () => {
  const rows = [slice("c", 2), slice("a", 1, { tokens: 5 }), slice("b", 2), slice("a", 1, { tokens: 7, cost: 0.5 })];
  const ranked = [slice("a", 2, { tokens: 12, cost: 0.5 }), slice("b", 2), slice("c", 2)];
  assert.deepEqual(rankSlices(rows), ranked);
  assert.deepEqual(rankSlices(rows.toReversed()), ranked);
});

test("only the busiest models are listed and the rest is summed", () => {
  const period = connectStatsPeriod(7, 0, NOW);
  const models = Array.from({ length: CONNECT_STATS_TOP_MODELS + 2 }, (_, index) =>
    slice(`model-${index}`, 100 - index, { tokens: 10, cost: 0.5 }),
  );
  const crowded = connectStatsSide(period, UNKNOWN, [], [], models.toReversed());
  assert.deepEqual(crowded.models, models.slice(0, CONNECT_STATS_TOP_MODELS));
  assert.deepEqual(crowded.otherModels, { count: 2, requests: 92 + 91, tokens: 20, cost: 1 });
  const exact = connectStatsSide(period, UNKNOWN, [], [], models.slice(0, CONNECT_STATS_TOP_MODELS));
  assert.equal(exact.models.length, CONNECT_STATS_TOP_MODELS);
  assert.equal(exact.otherModels, null);
});

test("only the offered ranges are accepted, 30 days by default", () => {
  assert.deepEqual(connectStatsSchema.parse({}), { days: 30 });
  assert.deepEqual(connectStatsQuerySchema.parse({}), { days: 30 });
  assert.deepEqual(
    ["7", "30", "90"].map((days) => connectStatsQuerySchema.parse({ days }).days),
    [7, 30, 90],
  );
  for (const query of [{ days: "14" }, { days: "" }, { days: "7.5" }, { days: "all" }, { days: "7", share: "x" }]) {
    assert.equal(connectStatsQuerySchema.safeParse(query).success, false, JSON.stringify(query));
  }
  for (const days of [0, 14, "7", null]) assert.equal(connectStatsSchema.safeParse({ days }).success, false, String(days));
});

test("a hub without shares and links reads no usage and no request logs", async () => {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  const { loadConnectStats } = await import("@/lib/connect/stats");
  const { PERMISSIONS } = await import("@/lib/auth/permissions");
  recordedDb.reset({});
  const viewer = {
    error: false as const,
    sessionId: "s1",
    user: { id: "u1", orgId: null } as never,
    isOwner: false,
    role: null,
    permissions: [PERMISSIONS.PROVIDERS_READ],
    secondFactor: "TOTP" as const,
    ipAddress: null,
    userAgent: null,
  };
  const stats = await runAsPrincipal(viewer, () => loadConnectStats({ days: 7 }));
  assert.deepEqual([stats.range, stats.shares.connections, stats.links.connections], [7, [], []]);
  assert.deepEqual([stats.shares.totals.errors, stats.shares.totals.rateLimited], [0, 0]);
  assert.deepEqual([stats.links.totals.errors, stats.links.totals.rateLimited], [null, null]);
  assert.deepEqual([...new Set(recordedDb.calls.map((call) => call.model))].sort(), ["ConnectLink", "ConnectShare", "Setting"]);
  assert.equal(
    recordedDb.calls.every((call) => call.method === "all" || call.method === "first"),
    true,
  );
});
