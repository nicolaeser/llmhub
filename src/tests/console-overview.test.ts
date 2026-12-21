import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { spyDuringTest } from "./support/test-spies";
import { conditionOn, equalities } from "./support/recorded-conditions";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { canOpenSection } from "@/lib/console/nav-access";
import {
  ATTENTION_LIMIT,
  capRatio,
  failingProviders,
  liveOverview,
  nearCap,
  nextStep,
  orderSteps,
  rankAttention,
} from "@/lib/console/overview-view";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import type { OverviewAttention } from "@/types/console";
import type { DeploymentHealthView } from "@/types/provider-health";

async function overviewFor(permissions: Permission[], orgId: string | null = "company") {
  const { loadOverview } = await import("@/lib/console/overview");
  const session: AuthenticatedSession = {
    error: false,
    sessionId: "session",
    user: { id: "reader", orgId } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
  return runAsPrincipal(session, () => loadOverview(canOpenSection));
}

test("the overview uses one scoped weekly aggregate and fills missing UTC days in order", async () => {
  const now = Date.parse("2027-01-01T00:00:00Z");
  spyDuringTest(Date, "now").mockImplementation(() => now);
  recordedDb.reset({
    UsageDaily: {
      first: () => ({ day: "2026-12-26" }),
      groupBy: () => [
        { day: "2027-01-01", requests: 2, errors: 1, cost: "0.1", promptTokens: BigInt(80), completionTokens: BigInt(30) },
        { day: "2026-12-26", requests: 6, errors: 2, cost: "0.2", promptTokens: BigInt(200), completionTokens: BigInt(50) },
      ],
    },
  });
  const page = await overviewFor(["spend:read", "keys:read"]);
  const [query] = recordedDb.called("UsageDaily", "groupBy");
  assert.ok(query);
  assert.deepEqual(equalities(query.where), [
    ["orgId", "company"],
    ["userId", "reader"],
  ]);
  assert.equal(conditionOn(query.where, "day", "gte")?.value, "2026-12-26");
  assert.equal(conditionOn(query.where, "day", "lte")?.value, "2027-01-01");
  assert.equal(recordedDb.called("UsageDaily", "aggregate").length, 0);
  assert.equal(page.at, now);
  const { USAGE_FEED } = await import("@/lib/usage/usage-today");
  const { applyLiveEvent } = await import("@/lib/updates/live-events");
  const previous = { at: now, ...page.daily![6] };
  const update = { at: now + 1, day: "2027-01-01", requests: 4, errors: 0, spend: 0.3, tokens: 150 };
  const event = USAGE_FEED.change(previous, update);
  const live = liveOverview(page, applyLiveEvent("usage", previous, event));
  assert.deepEqual(live.week, { requests: 10, errors: 2, spend: 0.5, tokens: 400 });
  assert.equal(live.today?.requests, 4);
  assert.equal(live.daily?.at(-1)?.tokens, 150);
  assert.deepEqual(live.attention, []);
  assert.equal(liveOverview(live, update), live);
  assert.equal(liveOverview(page, { ...update, day: "2027-01-02" }), page);
  assert.deepEqual(page.daily, [
    { day: "2026-12-26", requests: 6, errors: 2, spend: 0.2, tokens: 250 },
    ...["27", "28", "29", "30", "31"].map((day) => ({ day: `2026-12-${day}`, requests: 0, errors: 0, spend: 0, tokens: 0 })),
    { day: "2027-01-01", requests: 2, errors: 1, spend: 0.1, tokens: 110 },
  ]);
  assert.deepEqual(page.today, { requests: 2, errors: 1, spend: 0.1, tokens: 110 });
  assert.deepEqual(page.week, { requests: 8, errors: 3, spend: 0.3, tokens: 360 });
  assert.deepEqual(page.attention, [{ kind: "errors", id: "errors:today", count: 1, href: "/logs" }]);
  assert.equal(page.usageHref, "/usage");
  assert.equal(page.logsHref, "/logs");
  assert.equal(page.steps.find((step) => step.id === "request")?.href, "/logs");
});

test("an idle week retains the first request and limits all-spend access to the selected company", async () => {
  recordedDb.reset({ UsageDaily: { first: () => ({ day: "2020-01-01" }) } });
  const page = await overviewFor(["spend:read", "spend:read-all", "playground:use"]);
  assert.deepEqual(equalities(recordedDb.called("UsageDaily", "groupBy")[0].where), [["orgId", "company"]]);
  assert.deepEqual(page.steps, [{ id: "request", done: true, href: "/developer?tab=playground" }]);
  assert.equal(page.daily?.length, 7);
  assert.deepEqual(page.today, { requests: 0, errors: 0, spend: 0, tokens: 0 });
  assert.deepEqual(page.week, page.today);
  assert.deepEqual(page.attention, []);
});

test("the overview skips usage data and links without spend access", async () => {
  recordedDb.reset();
  const page = await overviewFor(["keys:read"]);
  assert.deepEqual(recordedDb.called("UsageDaily"), []);
  assert.equal(page.canEmbed, true);
  assert.equal(page.daily, null);
  assert.equal(page.today, null);
  assert.equal(page.week, null);
  assert.equal(page.usageHref, null);
  assert.equal(page.logsHref, null);
});

test("the widget link is available to platform overseers even without an embeddable metric", async () => {
  recordedDb.reset();
  assert.equal((await overviewFor(["models:read"], null)).canEmbed, false);
  assert.equal((await overviewFor(["models:read", "settings:manage"], null)).canEmbed, true);
});

function deployment(input: Partial<DeploymentHealthView> & Pick<DeploymentHealthView, "provider">): DeploymentHealthView {
  return {
    id: input.provider,
    alias: "gpt",
    model: "gpt",
    kind: "openai",
    attempts: 0,
    failures: 0,
    errorRate: 0,
    p50: null,
    p95: null,
    trips: 0,
    cooldownUntil: null,
    rejected: false,
    account: "",
    providerId: null,
    cooldown: null,
    ...input,
  };
}

test("a budget is near its cap from 80 percent and never without a cap", () => {
  assert.equal(capRatio(5, 0), null);
  assert.equal(nearCap(capRatio(79, 100)), false);
  assert.equal(nearCap(capRatio(80, 100)), true);
  assert.equal(nearCap(capRatio(120, 100)), true);
  assert.equal(nearCap(null), false);
});

test("providers count as failing while cooling down or after repeated errors", () => {
  const now = 1_000;
  const rows = [
    deployment({ provider: "Healthy", attempts: 40, failures: 1, errorRate: 0.025 }),
    deployment({ provider: "Flaky", attempts: 4, failures: 3, errorRate: 0.75 }),
    deployment({ provider: "Flaky", attempts: 2, failures: 2, errorRate: 1 }),
    deployment({ provider: "Paused", cooldownUntil: now + 10 }),
    deployment({ provider: "Recovered", cooldownUntil: now - 10 }),
    deployment({ provider: "Sparse", attempts: 2, failures: 2, errorRate: 1 }),
  ];
  assert.deepEqual(failingProviders(rows, now), [
    { name: "Paused", failures: 0, cooling: true },
    { name: "Flaky", failures: 3, cooling: false },
  ]);
});

test("attention lists exhausted budgets and paused providers first and stays short", () => {
  const errors: OverviewAttention = { kind: "errors", id: "errors", count: 3, href: "/logs" };
  const near: OverviewAttention = { kind: "budget", id: "near", target: "key", name: "a", ratio: 0.9, href: null };
  const over: OverviewAttention = { kind: "budget", id: "over", target: "company", name: "b", ratio: 1.2, href: null };
  const paused: OverviewAttention = { kind: "provider", id: "paused", name: "p", failures: 0, cooling: true, href: null };
  assert.deepEqual(
    rankAttention([errors, near, over, paused]).map((item) => item.id),
    ["over", "paused", "near", "errors"],
  );
  const many = Array.from({ length: ATTENTION_LIMIT + 3 }, (_, index) => ({ ...near, id: `n${index}` }));
  assert.equal(rankAttention(many).length, ATTENTION_LIMIT);
});

test("setup steps keep the product order and point at the first open step", () => {
  const steps = orderSteps([
    { id: "key", done: false, href: "/keys" },
    { id: "provider", done: true, href: "/providers" },
    { id: "request", done: false, href: null },
  ]);
  assert.deepEqual(
    steps.map((step) => step.id),
    ["provider", "key", "request"],
  );
  assert.equal(nextStep(steps)?.id, "key");
  assert.equal(nextStep(steps.map((step) => ({ ...step, done: true }))), null);
});
