import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { cappedLimits, CEILING_RECHECK_MS, ceilingHoldUntil } from "@/lib/gateway/routing/quota";
import type { JsonMap } from "@/types/gateway";
import type { LimitWindow, SubscriptionLimits } from "@/types/providers";
import type { ResolvedDeployment } from "@/types/routing";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const HOUR = 3_600_000;

function at(time: number): string {
  return new Date(time).toISOString();
}

function window(change: Partial<LimitWindow>): LimitWindow {
  return { scope: "", usedPercent: 0, windowSeconds: 18_000, resetsAt: at(NOW + HOUR), limitReached: false, ...change };
}

function limits(...windows: LimitWindow[]): SubscriptionLimits {
  return { plan: "pro", windows, credits: null, resetCredits: null, extraUsage: null, fetchedAt: at(NOW) };
}

test("the default ceiling of 100 percent never holds an account", () => {
  const busy = limits(window({ usedPercent: 99 }), window({ usedPercent: 95, windowSeconds: 604_800 }));
  assert.equal(ceilingHoldUntil(busy, "gpt-test", 100, NOW), null);
  assert.equal(cappedLimits(busy, 100), busy);
});

test("a five-hour window at the ceiling holds the account until that window resets", () => {
  const session = limits(window({ usedPercent: 80, resetsAt: at(NOW + 2 * HOUR) }));
  assert.equal(ceilingHoldUntil(session, "gpt-test", 80, NOW), NOW + 2 * HOUR);
  assert.equal(ceilingHoldUntil(session, "gpt-test", 85, NOW), null);
});

test("a weekly window at the ceiling holds the account until the latest held window resets", () => {
  const both = limits(
    window({ usedPercent: 82, resetsAt: at(NOW + HOUR) }),
    window({ usedPercent: 90, windowSeconds: 604_800, resetsAt: at(NOW + 72 * HOUR) }),
  );
  assert.equal(ceilingHoldUntil(both, "gpt-test", 80, NOW), NOW + 72 * HOUR);
  const weekOnly = limits(
    window({ usedPercent: 10, resetsAt: at(NOW + HOUR) }),
    window({ usedPercent: 75, windowSeconds: 604_800, resetsAt: at(NOW + 48 * HOUR) }),
  );
  assert.equal(ceilingHoldUntil(weekOnly, "gpt-test", 70, NOW), NOW + 48 * HOUR);
});

test("a model-scoped window holds only the models it covers", () => {
  const scoped = limits(
    window({ usedPercent: 20 }),
    window({ scope: "Opus", usedPercent: 85, windowSeconds: 604_800, resetsAt: at(NOW + 24 * HOUR) }),
  );
  assert.equal(ceilingHoldUntil(scoped, "claude-opus-5-5", 80, NOW), NOW + 24 * HOUR);
  assert.equal(ceilingHoldUntil(scoped, "claude-sonnet-5-5", 80, NOW), null);
  const exact = limits(
    window({ scope: "gemini-2.5-flash", exactScope: true, usedPercent: 90, resetsAt: at(NOW + HOUR) }),
  );
  assert.equal(ceilingHoldUntil(exact, "gemini-2.5-flash", 80, NOW), NOW + HOUR);
  assert.equal(ceilingHoldUntil(exact, "gemini-2.5-flash-lite", 80, NOW), null);
});

test("a held window without a reset time is checked again after the recheck delay", () => {
  const unknown = limits(window({ usedPercent: 85, resetsAt: null }));
  assert.equal(ceilingHoldUntil(unknown, "gpt-test", 80, NOW), NOW + CEILING_RECHECK_MS);
});

test("a window whose reset has passed and display-only buckets never hold an account", () => {
  const passed = limits(window({ usedPercent: 95, resetsAt: at(NOW - 1_000) }));
  assert.equal(ceilingHoldUntil(passed, "gpt-test", 80, NOW), null);
  const bucket = limits(window({ usedPercent: 95, accountBucket: "gemini-5h" }));
  assert.equal(ceilingHoldUntil(bucket, "gpt-test", 80, NOW), null);
  assert.equal(cappedLimits(bucket, 80), bucket);
});

test("an account at its real limit is left to the real-limit handling", () => {
  const full = limits(window({ usedPercent: 100, limitReached: true, resetsAt: at(NOW + HOUR) }));
  assert.equal(ceilingHoldUntil(full, "gpt-test", 80, NOW), null);
});

test("capped limits mark windows at the ceiling as reached and keep their usage", () => {
  const capped = cappedLimits(
    limits(window({ usedPercent: 81 }), window({ usedPercent: 40, windowSeconds: 604_800 })),
    80,
  );
  assert.deepEqual(
    capped.windows.map((item) => [item.usedPercent, item.limitReached]),
    [
      [81, true],
      [40, false],
    ],
  );
});

type FakeAccount = { id: string; weight: number; ceiling?: number };

const ACCOUNTS: FakeAccount[] = [
  { id: "cap-a", weight: 10, ceiling: 80 },
  { id: "cap-b", weight: 5 },
];

function groupRow(alias: string, accounts: FakeAccount[]) {
  return {
    alias,
    enabled: true,
    strategy: "priority",
    billingMode: "routed",
    priceInput: 0,
    priceOutput: 0,
    priceTimeZone: "UTC",
    priceWindows: [],
    overflowGroup: "",
    numRetries: 0,
    fallbackGroups: [],
    deployments: accounts.map((account) => ({
      id: `${alias}-${account.id}`,
      kind: "codex",
      baseUrl: "",
      model: "gpt-test",
      weight: account.weight,
      costInput: 0,
      costOutput: 0,
      providerId: account.id,
      provider: {
        id: account.id,
        kind: "codex",
        baseUrl: "",
        apiKey: "",
        zdr: false,
        retentionDays: null,
        region: "",
        noTraining: false,
        enabled: true,
        restricted: false,
        ...(account.ceiling === undefined ? {} : { usageCeiling: account.ceiling }),
        assignments: [],
        login: { status: "active" },
      },
    })),
  };
}

const groups = new Map<string, ReturnType<typeof groupRow>>();
const resetChecks: string[] = [];

recordedDb.base = {
  ModelGroup: { first: (call: DbCall) => groups.get(String((call.where[0] as { alias: string }).alias)) ?? null },
  ProviderConnection: {
    all: () => [],
    first: (call: DbCall) => {
      resetChecks.push(String((call.where[0] as { id: string }).id));
      return null;
    },
  },
  Deployment: { all: () => [] },
  ProviderLogin: { first: () => null },
  AccountRouting: { all: () => [] },
  Setting: { first: () => null },
  GatewayAuditLog: { create: () => ({}) },
};

delete process.env.REDIS_URL;

let alias = "";
let counter = 0;

function freshGroup(accounts = ACCOUNTS): void {
  counter += 1;
  alias = `ceiling-${counter}`;
  groups.set(alias, groupRow(alias, accounts));
}

async function route(served: string[], request?: JsonMap) {
  const { withDeployment } = await import("@/lib/gateway/dispatch/chat");
  return withDeployment(
    [alias],
    {},
    async (dep: ResolvedDeployment) => {
      served.push(dep.provider_id);
      return "answer";
    },
    { pool: "subscription", request },
  );
}

function liveLimits(usedPercent: number, resetAt: number, weekPercent = 10): SubscriptionLimits {
  const now = Date.now();
  return {
    plan: "pro",
    windows: [
      { scope: "", usedPercent, windowSeconds: 18_000, resetsAt: at(resetAt), limitReached: usedPercent >= 100 },
      { scope: "", usedPercent: weekPercent, windowSeconds: 604_800, resetsAt: at(now + 96 * HOUR), limitReached: false },
    ],
    credits: null,
    resetCredits: null,
    extraUsage: null,
    fetchedAt: at(now),
  };
}

async function remember(entries: Record<string, SubscriptionLimits>): Promise<() => void> {
  const { rememberLimits, dropCachedLimits } = await import("@/lib/gateway/upstreams/subscription-limits");
  for (const [id, value] of Object.entries(entries)) rememberLimits(id, value);
  return () => {
    for (const id of Object.keys(entries)) dropCachedLimits(id);
  };
}

beforeEach(async () => {
  const { forgetPins } = await import("@/lib/gateway/routing/account-affinity");
  forgetPins();
  resetChecks.length = 0;
  freshGroup();
});

test("an account over its ceiling is skipped and the request goes to the next account", async () => {
  const forget = await remember({
    "cap-a": liveLimits(85, Date.now() + 2 * HOUR),
    "cap-b": liveLimits(30, Date.now() + 3 * HOUR),
  });
  try {
    const served: string[] = [];
    const routed = await route(served);
    assert.deepEqual(served, ["cap-b"]);
    assert.equal(routed.dep.provider_id, "cap-b");
  } finally {
    forget();
  }
});

test("an account below its ceiling and an account without one keep serving", async () => {
  const forget = await remember({
    "cap-a": liveLimits(70, Date.now() + 2 * HOUR),
    "cap-b": liveLimits(95, Date.now() + 3 * HOUR),
  });
  try {
    const served: string[] = [];
    await route(served);
    assert.deepEqual(served, ["cap-a"]);
    freshGroup([{ id: "cap-b", weight: 10 }]);
    served.length = 0;
    await route(served);
    assert.deepEqual(served, ["cap-b"]);
  } finally {
    forget();
  }
});

test("when every account is over its ceiling the caller gets a usage limit error with the earliest reset", async () => {
  const resetA = Date.now() + 2 * HOUR;
  const resetB = Date.now() + 3 * HOUR;
  freshGroup([
    { id: "cap-a", weight: 10, ceiling: 80 },
    { id: "cap-b", weight: 5, ceiling: 50 },
  ]);
  const forget = await remember({ "cap-a": liveLimits(85, resetA), "cap-b": liveLimits(60, resetB) });
  try {
    const { toGateError } = await import("@/lib/gateway/access/gate");
    const served: string[] = [];
    const gate = toGateError(await route(served).catch((err: unknown) => err));
    assert.deepEqual(served, []);
    assert.equal(gate.status, 429);
    assert.equal(gate.code, "rate_limit_exceeded");
    assert.equal(gate.retryAt, resetA);
    assert.match(gate.message, /accounts have reached their usage limit; /);
  } finally {
    forget();
  }
});

test("a ceiling never triggers a banked reset, because no upstream limit answer happens", async () => {
  freshGroup([{ id: "cap-a", weight: 10, ceiling: 60 }]);
  const forget = await remember({ "cap-a": liveLimits(65, Date.now() + 2 * HOUR) });
  try {
    const served: string[] = [];
    await route(served).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(served, []);
    assert.deepEqual(resetChecks, []);
  } finally {
    forget();
  }
});

test("a new forecast redirects new requests but a pinned session moves only at the ceiling", async () => {
  const request: JsonMap = { model: "gpt-test", prompt_cache_key: "ceiling-session", input: "hi" };
  const forget = await remember({
    "cap-a": liveLimits(20, Date.now() + 2 * HOUR),
    "cap-b": liveLimits(20, Date.now() + 3 * HOUR),
  });
  try {
    const served: string[] = [];
    await route(served, request);
    const { readPin, runSession } = await import("@/lib/gateway/routing/account-affinity");
    const session = runSession(request);
    assert.equal((await readPin("codex", session))?.providerId, "cap-a");
    const { rememberLimits } = await import("@/lib/gateway/upstreams/subscription-limits");
    rememberLimits("cap-a", liveLimits(40, Date.now() + 2 * HOUR));
    const newRequest = await route([]);
    assert.equal(newRequest.dep.provider_id, "cap-b");
    await route(served, request);
    assert.deepEqual(served, ["cap-a", "cap-a"]);
    rememberLimits("cap-a", liveLimits(81, Date.now() + 2 * HOUR));
    await route(served, request);
    assert.deepEqual(served, ["cap-a", "cap-a", "cap-b"]);
    assert.equal((await readPin("codex", session))?.providerId, "cap-b");
  } finally {
    forget();
  }
});

test("a deployment cooling down still counts with its cooldown next to a held account", async () => {
  const { markFailure } = await import("@/lib/gateway/routing/runtime");
  const cooldownEnd = Date.now() + 90 * 60_000;
  const forget = await remember({ "cap-a": liveLimits(85, Date.now() + 2 * HOUR) });
  markFailure({ id: `${alias}-cap-b` } as ResolvedDeployment, cooldownEnd);
  try {
    const { toGateError } = await import("@/lib/gateway/access/gate");
    const served: string[] = [];
    const gate = toGateError(await route(served).catch((err: unknown) => err));
    assert.deepEqual(served, []);
    assert.equal(gate.status, 429);
    assert.equal(gate.retryAt, cooldownEnd);
  } finally {
    forget();
  }
});
