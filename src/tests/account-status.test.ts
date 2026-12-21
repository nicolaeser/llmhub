import assert from "node:assert/strict";
import { test } from "bun:test";
import { accountState, partialLimits, recoveryAt } from "@/app/(app)/providers/_components/account-status";
import { unusedAtReset } from "@/app/(app)/providers/_components/limit-timing";
import { limitGroups } from "@/lib/gateway/upstreams/limit-groups";
import type { AccountLimits, LimitSnapshot, LimitWindow, ProviderView } from "@/types/providers";

const NOW = Date.parse("2026-10-12T12:00:00Z");
const HOUR = 3_600_000;
const iso = (hours: number) => new Date(NOW + hours * HOUR).toISOString();

function provider(kind: string): ProviderView {
  return {
    id: `${kind}-1`,
    name: kind,
    kind,
    baseUrl: "",
    hasApiKey: false,
    enabled: true,
    restricted: false,
    internal: false,
    newModels: "auto",
    concurrency: { limit: null, adaptive: false, defaultLimit: 8 },
    usageCeiling: 100,
    assignments: [],
    signIn: { account: "user@example.test", plan: "pro", status: "active" },
    connect: null,
    sharedVia: null,
    manageActive: false,
    lastUsedAt: null,
    discovered: [],
    policy: { zdr: false, retentionDays: null, region: "", noTraining: false },
    vertex: null,
  };
}

function entry(windows: LimitWindow[]): AccountLimits {
  return {
    id: "account",
    error: "",
    limits: { plan: "pro", windows, credits: null, resetCredits: null, extraUsage: null, fetchedAt: iso(0) },
  };
}

function model(scope: string, usedPercent: number, hours: number | null): LimitWindow {
  return {
    scope,
    usedPercent,
    windowSeconds: 0,
    resetsAt: hours === null ? null : iso(hours),
    limitReached: usedPercent >= 100,
  };
}

function plan(usedPercent: number, windowSeconds: number, hours: number): LimitWindow {
  return { scope: "", usedPercent, windowSeconds, resetsAt: iso(hours), limitReached: usedPercent >= 100 };
}

const antigravity = provider("antigravity");
const claude = provider("claude");

test("meters forecast each available window separately and omit unreliable data", () => {
  const { limits } = entry([plan(20, 18_000, 2.5), plan(35, 604_800, 84)]);
  const account = { state: "available", failure: "", ceiling: 80, limits } as const;
  const groups = limitGroups("claude", limits, NOW);
  assert.deepEqual(groups.map((group) => unusedAtReset(group, account, NOW)), [40, 10]);
  const group = groups[0]!;
  assert.equal(unusedAtReset(group, { ...account, state: "paused" }, NOW), null);
  assert.equal(unusedAtReset(group, { ...account, failure: "UPSTREAM_FAILED" }, NOW), null);
  assert.equal(unusedAtReset({ ...group, uniform: false }, account, NOW), null);
  assert.equal(unusedAtReset(group, account, NOW + 3 * HOUR), null);
});

test("an antigravity account is limited once every visible group is exhausted", () => {
  const full = entry([
    model("claude-sonnet-4-6", 100, 5),
    model("gemini-3-flash", 100, 2),
    model("gemini-3-pro-high", 100, 9),
    model("gemini-3-pro-low", 100, 7),
    model("gemini-2.5-pro", 10, 1),
    model("chat_20706", 0, null),
  ]);
  assert.equal(accountState(antigravity, full, true, NOW), "limited");
  assert.equal(recoveryAt(antigravity, full, NOW), NOW + 9 * HOUR);
  assert.equal(partialLimits(antigravity, full, NOW), null);
  assert.equal(accountState(antigravity, full, true, NOW + 10 * HOUR), "available");
  assert.equal(recoveryAt(antigravity, entry([model("claude-sonnet-4-6", 100, null)]), NOW), null);
});

function bucket(id: string, usedPercent: number, hours: number, windowSeconds: number): LimitWindow {
  return {
    scope: id,
    exactScope: true,
    accountBucket: id,
    label: "Gemini Models",
    usedPercent,
    windowSeconds,
    resetsAt: iso(hours),
    limitReached: usedPercent >= 100,
  };
}

test("account-level meters never decide whether an antigravity account counts as limited", () => {
  const families = [model("claude-sonnet-4-6", 100, 5), model("gemini-3-flash", 100, 2)];
  const roomy = entry([...families, bucket("gemini-5h", 10, 3, 18_000)]);
  assert.equal(accountState(antigravity, roomy, true, NOW), "limited");
  assert.equal(recoveryAt(antigravity, roomy, NOW), NOW + 5 * HOUR);
  assert.equal(partialLimits(antigravity, roomy, NOW), null);

  const full = entry([model("claude-sonnet-4-6", 40, 5), bucket("gemini-5h", 100, 3, 18_000), bucket("gemini-weekly", 100, 72, 604_800)]);
  assert.equal(accountState(antigravity, full, true, NOW), "available");
  assert.equal(recoveryAt(antigravity, full, NOW), null);
  assert.deepEqual(partialLimits(antigravity, full, NOW), { reached: 2, total: 3 });

  const only = entry([bucket("gemini-weekly", 100, 72, 604_800)]);
  assert.equal(accountState(antigravity, only, true, NOW), "available");
  assert.deepEqual(partialLimits(antigravity, only, NOW), { reached: 1, total: 1 });
});

test("an antigravity account with some exhausted groups stays available and reports them", () => {
  const some = entry([
    model("claude-sonnet-4-6", 100, 5),
    model("gemini-3-flash", 40, 2),
    model("gemini-3-pro-high", 0, null),
  ]);
  assert.equal(accountState(antigravity, some, true, NOW), "available");
  assert.deepEqual(partialLimits(antigravity, some, NOW), { reached: 1, total: 3 });
  assert.equal(recoveryAt(antigravity, some, NOW), null);
  assert.equal(partialLimits(antigravity, entry([model("gemini-3-flash", 40, 2)]), NOW), null);
});

test("a group with only some models at their limit does not limit the account", () => {
  const split = entry([model("gemini-3-flash", 100, 2), model("gemini-3.8-flash-high", 30, 4)]);
  assert.equal(accountState(antigravity, split, true, NOW), "available");
  assert.deepEqual(partialLimits(antigravity, split, NOW), { reached: 1, total: 1 });
});

test("hidden antigravity models never limit an account", () => {
  const hidden = entry([model("gemini-2.5-pro", 100, 2), model("gemini-2.5-flash-thinking", 100, 2), model("gemini-3-flash", 0, null)]);
  assert.equal(accountState(antigravity, hidden, true, NOW), "available");
  assert.equal(partialLimits(antigravity, hidden, NOW), null);
});

test("plan windows keep deciding accounts that have them", () => {
  const scopedFull = entry([
    plan(20, 18_000, 3),
    plan(50, 604_800, 80),
    { ...model("Opus", 100, 80), windowSeconds: 604_800 },
  ]);
  assert.equal(accountState(claude, scopedFull, true, NOW), "available");
  assert.deepEqual(partialLimits(claude, scopedFull, NOW), { reached: 1, total: 3 });

  const planFull = entry([plan(100, 18_000, 3), plan(100, 604_800, 80), { ...model("Opus", 100, 90), windowSeconds: 604_800 }]);
  assert.equal(accountState(claude, planFull, true, NOW), "limited");
  assert.equal(recoveryAt(claude, planFull, NOW), NOW + 80 * HOUR);
  assert.equal(partialLimits(claude, planFull, NOW), null);

  assert.equal(accountState(claude, entry([]), true, NOW), "available");
  assert.equal(partialLimits(claude, entry([]), NOW), null);
  assert.equal(accountState(claude, undefined, true, NOW), "checking");
  assert.equal(recoveryAt(claude, undefined, NOW), null);
});

test("overlapping refreshes of one account keep it busy until the last one ends", async () => {
  const { finishedRefresh, startedRefresh } = await import("@/app/(app)/providers/_components/account-refreshes");
  const twice = startedRefresh(startedRefresh(startedRefresh([], "a"), "b"), "a");
  assert.deepEqual(twice, ["a", "b", "a"]);
  const once = finishedRefresh(twice, "a");
  assert.deepEqual(once, ["b", "a"]);
  assert.deepEqual(finishedRefresh(once, "a"), ["b"]);
  assert.equal(finishedRefresh(once, "missing"), once);
});

test("accounts a refresh left running stay awaited until a newer snapshot version arrives", async () => {
  const { awaitedRefreshes, stillAwaited } = await import("@/app/(app)/providers/_components/account-refreshes");
  const snapshot = (id: string, version: number) => ({ id, version }) as LimitSnapshot;
  const awaited = awaitedRefreshes({ a: "pending", b: "refreshed", c: "pending" }, [snapshot("a", 4), snapshot("b", 7)]);
  assert.deepEqual(awaited, { a: 4, c: -1 });
  assert.deepEqual(stillAwaited(awaited, { a: snapshot("a", 4) }), ["a", "c"]);
  assert.deepEqual(stillAwaited(awaited, { a: snapshot("a", 5), c: snapshot("c", 0) }), []);
  assert.deepEqual(awaitedRefreshes(undefined, [snapshot("a", 4)]), {});
});

test("a refresh notice counts only the accounts that were not read", async () => {
  const { refreshNotice } = await import("@/app/(app)/providers/_components/account-refreshes");
  assert.equal(refreshNotice(undefined), null);
  assert.equal(refreshNotice({ a: "refreshed", b: "pending" }), null);
  assert.deepEqual(
    refreshNotice({ a: "recent", b: "recent", c: "blocked", d: "failed", e: "refreshed", f: "capped", g: "capped" }),
    { recent: 2, blocked: 1, capped: 2, failed: 1 },
  );
});

test("an account over its usage ceiling reads as limited until the held window resets", () => {
  const capped = { ...claude, usageCeiling: 80 };
  const week = entry([plan(85, 18_000, 2), plan(40, 604_800, 72)]);
  assert.equal(accountState(claude, week, true, NOW), "available");
  assert.equal(accountState(capped, week, true, NOW), "limited");
  assert.equal(recoveryAt(capped, week, NOW), NOW + 2 * HOUR);
  assert.equal(accountState(capped, week, true, NOW + 3 * HOUR), "available");
  const scoped = entry([plan(20, 18_000, 2), { ...model("Opus", 82, 24), windowSeconds: 604_800 }]);
  assert.equal(accountState(capped, scoped, true, NOW), "available");
  assert.deepEqual(partialLimits(capped, scoped, NOW), { reached: 1, total: 2 });
});
