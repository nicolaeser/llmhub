import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  inviteTarget,
  linkState,
  reservePercent,
  reserves,
  sharedAccountIds,
  shareState,
} from "@/app/(app)/providers/_components/connect-view";
import { shareBudgetUsage, sharedLimits, sharedStatus, sharedWindow } from "@/lib/connect/share-state";
import { periodElapsed } from "@/lib/gateway/billing/period";
import { usageRatio } from "@/lib/gateway/request-logs/log-live";
import { connectSyncPlan } from "@/lib/connect/link-sync";
import { asksNoLogging, asksNoPii, heldForLogging, heldForPii, heldForPolicy, holdReason, hostLogging } from "@/lib/connect/protocol";
import { connectHeaders, connectUrl, viaConnect } from "@/lib/gateway/upstreams/connect";
import { withHubServiceMode } from "@/lib/gateway/dispatch/service-mode";
import { GateError } from "@/lib/gateway/errors";
import type { ConnectStateAccount } from "@/types/connect";
import type { LimitWindow } from "@/types/providers";
import type { ResolvedDeployment } from "@/types/routing";

function window(usedPercent: number, extra: Partial<LimitWindow> = {}): LimitWindow {
  return { scope: "", usedPercent, windowSeconds: 18_000, resetsAt: "2026-11-30T15:00:00.000Z", limitReached: false, ...extra };
}

function account(id: string): ConnectStateAccount {
  return { id, kind: "claude", account: "ni***@example.test", plan: "max", status: "active", limits: null, models: [] };
}

function deployment(connect: boolean): ResolvedDeployment {
  return {
    id: "dep-1",
    kind: "claude",
    base_url: "",
    model: "claude-sonnet-5-5",
    weight: 1,
    cost_input_per_1k: 0,
    cost_output_per_1k: 0,
    provider_id: "acct-1",
    provider: {
      id: "acct-1",
      kind: "claude",
      baseUrl: connect ? "https://host.example.test/api/connect/v1/" : "",
      apiKey: "",
      zdr: false,
      retentionDays: null,
      region: "",
      noTraining: false,
      enabled: true,
      restricted: false,
      internal: false,
      assignments: [],
      login: connect ? null : { status: "active" },
      connect: connect
        ? {
            linkId: "link-1",
            remoteId: "remote-1",
            status: "active",
            requireNoLogging: false,
            requireNoPii: false,
            held: false,
            holdReason: "none",
          }
        : null,
    },
  };
}

test("a share with a reserve shows the other hub its own part of every limit", () => {
  assert.deepEqual(sharedWindow(window(35), 70), window(50));
  assert.deepEqual(sharedWindow(window(70), 70), window(100, { limitReached: true }));
  assert.deepEqual(sharedWindow(window(90), 70), window(100, { limitReached: true }));
  assert.deepEqual(sharedWindow(window(33.3), 50), window(66.6));
  const full = window(42, { key: "five_hour", label: "5 hours", scope: "Opus", exactScope: true });
  assert.equal(sharedWindow(full, 100), full);
  assert.deepEqual(sharedWindow(full, 84), { ...full, usedPercent: 50 });
});

test("limits handed to another hub carry no credit, reset, or extra usage details", () => {
  const shared = sharedLimits(
    {
      plan: "max",
      windows: [window(10)],
      credits: { unlimited: false, balance: "12.50" },
      resetCredits: null,
      extraUsage: { usedCents: 1, limitCents: 2, percent: 50 },
      fetchedAt: "2026-11-30T12:00:00.000Z",
      observedAt: "2026-11-30T12:01:00.000Z",
    },
    100,
  );
  assert.deepEqual(shared, {
    plan: "max",
    windows: [window(10)],
    credits: null,
    resetCredits: null,
    extraUsage: null,
    fetchedAt: "2026-11-30T12:00:00.000Z",
    observedAt: "2026-11-30T12:01:00.000Z",
  });
});

test("a shared account is active only while the share, the account, and its sign-in are", () => {
  const active = { kind: "claude", enabled: true, login: { status: "active" } };
  assert.equal(sharedStatus({ enabled: true }, active), "active");
  assert.equal(sharedStatus({ enabled: false }, active), "paused");
  assert.equal(sharedStatus({ enabled: true }, { ...active, enabled: false }), "paused");
  assert.equal(sharedStatus({ enabled: true }, { ...active, login: { status: "expired" } }), "expired");
  assert.equal(sharedStatus({ enabled: false }, { ...active, login: null }), "expired");
});

test("a shared API provider needs no sign-in and follows the share and the provider", () => {
  const api = { kind: "openai", enabled: true, login: null };
  assert.equal(sharedStatus({ enabled: true }, api), "active");
  assert.equal(sharedStatus({ enabled: false }, api), "paused");
  assert.equal(sharedStatus({ enabled: true }, { ...api, enabled: false }), "paused");
});

test("a share saves API providers only while API sharing is on, and only accounts the hub offers", () => {
  const offered = [
    { providerId: "claude-1", pool: "subscription" as const },
    { providerId: "openai-1", pool: "api" as const },
    { providerId: "codex-1", pool: "subscription" as const },
  ];
  const selected = ["openai-1", "claude-1", "gone-1", "claude-1"];
  assert.deepEqual(sharedAccountIds(offered, selected, true), ["openai-1", "claude-1"]);
  assert.deepEqual(sharedAccountIds(offered, selected, false), ["claude-1"]);
  assert.deepEqual(sharedAccountIds(offered, ["openai-1"], false), []);
  assert.deepEqual(sharedAccountIds([], selected, true), []);
});

test("a sync adds new accounts, updates known ones, and removes those no longer shared", () => {
  const plan = connectSyncPlan(
    [
      { providerId: "local-a", remoteId: "a" },
      { providerId: "local-b", remoteId: "b" },
    ],
    [account("b"), account("c")],
  );
  assert.deepEqual(plan.create.map((item) => item.id), ["c"]);
  assert.deepEqual(plan.update.map((item) => [item.providerId, item.account.id]), [["local-b", "b"]]);
  assert.deepEqual(plan.remove, ["local-a"]);
  assert.deepEqual(connectSyncPlan([], []), { create: [], update: [], remove: [] });
});

test("requests for a shared account go to the connect surface of the other hub", () => {
  const dep = deployment(true);
  assert.equal(viaConnect(dep), true);
  assert.equal(viaConnect(deployment(false)), false);
  assert.equal(connectUrl(dep, "/chat/completions"), "https://host.example.test/api/connect/v1/chat/completions");
  assert.equal(connectUrl(dep, "/v1/messages"), "https://host.example.test/api/connect/v1/messages");
  assert.equal(connectUrl(dep, "v1/messages/count_tokens"), "https://host.example.test/api/connect/v1/messages/count_tokens");
  for (const path of ["/embeddings", "/responses", "/v1/models", "/images/generations"]) {
    assert.throws(
      () => connectUrl(dep, path),
      (err: unknown) => err instanceof GateError && err.code === "unsupported_endpoint",
    );
  }
});

test("the other hub gets the connect token and client headers, never credentials the client sent", () => {
  const headers = connectHeaders(
    { key: "lhc_token", headers: { "x-llmhub-connect-account": "remote-1" } },
    {
      "User-Agent": "claude-cli/2.1",
      "anthropic-beta": "context-1m",
      "anthropic-version": "2023-06-01",
      Authorization: "Bearer sk-hub-client",
      "x-api-key": "sk-hub-client",
      "x-llmhub-label-team": "blue",
      "x-session-affinity": "abc",
      "content-type": "text/plain",
    },
  );
  assert.deepEqual(headers, {
    "user-agent": "claude-cli/2.1",
    "anthropic-beta": "context-1m",
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json",
    Authorization: "Bearer lhc_token",
    "x-llmhub-connect-account": "remote-1",
  });
  assert.equal(JSON.stringify(headers).includes("sk-hub-client"), false);
});

test("the requested service mode travels in the hub's own words", () => {
  assert.deepEqual(withHubServiceMode({ model: "m", speed: "fast" }), { model: "m", service_tier: "fast" });
  assert.deepEqual(withHubServiceMode({ model: "m", service_tier: "priority" }), { model: "m", service_tier: "priority" });
  assert.deepEqual(withHubServiceMode({ model: "m" }, "fast"), { model: "m", service_tier: "fast" });
  const plain = { model: "m", messages: [] };
  assert.equal(withHubServiceMode(plain), plain);
});

test("link and share states read from what the other side reported", () => {
  assert.equal(linkState({ status: "active", paused: false, held: false }), "active");
  assert.equal(linkState({ status: "active", paused: true, held: true }), "paused");
  assert.equal(linkState({ status: "active", paused: false, held: true }), "held");
  assert.equal(linkState({ status: "error", paused: true, held: true }), "error");
  assert.equal(linkState({ status: "revoked", paused: false, held: false }), "revoked");
  assert.equal(shareState({ enabled: true, claimed: false }), "waiting");
  assert.equal(shareState({ enabled: true, claimed: true }), "active");
  assert.equal(shareState({ enabled: false, claimed: true }), "paused");
  assert.deepEqual([reserves(100), reserves(70), reservePercent(70)], [false, true, 30]);
});

test("a link with separate logging and PII flags holds back independently while the other hub enables or omits them", () => {
  assert.equal(heldForLogging({ requireNoLogging: false, hostLogsContent: true }), false);
  assert.equal(heldForLogging({ requireNoLogging: false, hostLogsContent: null }), false);
  assert.equal(heldForLogging({ requireNoLogging: true, hostLogsContent: false }), false);
  assert.equal(heldForLogging({ requireNoLogging: true, hostLogsContent: true }), true);
  assert.equal(heldForLogging({ requireNoLogging: true, hostLogsContent: null }), true);
  assert.equal(heldForPii({ requireNoPii: false, hostInspectsPii: true }), false);
  assert.equal(heldForPii({ requireNoPii: false, hostInspectsPii: null }), false);
  assert.equal(heldForPii({ requireNoPii: true, hostInspectsPii: false }), false);
  assert.equal(heldForPii({ requireNoPii: true, hostInspectsPii: true }), true);
  assert.equal(heldForPii({ requireNoPii: true, hostInspectsPii: null }), true);
  assert.equal(
    holdReason({ requireNoLogging: false, hostLogsContent: true, requireNoPii: false, hostInspectsPii: true }),
    "none",
  );
  assert.equal(
    holdReason({ requireNoLogging: true, hostLogsContent: true, requireNoPii: false, hostInspectsPii: true }),
    "logging",
  );
  assert.equal(
    holdReason({ requireNoLogging: false, hostLogsContent: true, requireNoPii: true, hostInspectsPii: true }),
    "pii",
  );
  assert.equal(
    holdReason({ requireNoLogging: true, hostLogsContent: true, requireNoPii: true, hostInspectsPii: null }),
    "both",
  );
  assert.equal(
    heldForPolicy({ requireNoLogging: false, hostLogsContent: true, requireNoPii: true, hostInspectsPii: false }),
    false,
  );
  assert.deepEqual([hostLogging(true), hostLogging(false), hostLogging(null)], ["on", "off", "unknown"]);
  assert.equal(asksNoLogging(new Headers({ "x-llmhub-connect-no-logging": "1" })), true);
  assert.equal(asksNoLogging(new Headers({ "x-llmhub-connect-no-logging": "yes" })), false);
  assert.equal(asksNoLogging(new Headers()), false);
  assert.equal(asksNoPii(new Headers({ "x-llmhub-connect-no-pii": "1" })), true);
  assert.equal(asksNoPii(new Headers({ "x-llmhub-connect-no-pii": "yes" })), false);
  assert.equal(asksNoPii(new Headers()), false);
});

test("the invite dialog asks for confirmation only for unencrypted or private addresses", () => {
  assert.deepEqual(inviteTarget("https://hub.example.test"), { host: "hub.example.test", secure: true, privateAddress: false });
  assert.deepEqual(inviteTarget("https://hub.example.test:8443/base"), { host: "hub.example.test:8443", secure: true, privateAddress: false });
  assert.deepEqual(inviteTarget("http://hub.example.test"), { host: "hub.example.test", secure: false, privateAddress: false });
  for (const url of [
    "https://localhost:3000",
    "https://hub.local",
    "https://hub.internal",
    "https://nas.home.arpa",
    "https://10.20.0.8",
    "https://172.16.4.2",
    "https://192.168.1.10:3000",
    "https://100.64.0.7",
    "https://[fd7a:115c:a1e0::1]",
    "https://[::1]:3000",
  ]) {
    assert.equal(inviteTarget(url)?.privateAddress, true, url);
  }
  assert.equal(inviteTarget("https://[2001:db8::1]")?.privateAddress, false);
  assert.equal(inviteTarget("not a url"), null);
});

test("the invite dialog matches the exact private IPv4 range boundaries", () => {
  for (let octet = 0; octet < 256; octet++) {
    assert.equal(inviteTarget(`https://${octet}.0.0.1`)?.privateAddress, octet === 10 || octet === 127);
    assert.equal(inviteTarget(`https://172.${octet}.0.1`)?.privateAddress, octet >= 16 && octet <= 31);
    assert.equal(inviteTarget(`https://100.${octet}.0.1`)?.privateAddress, octet >= 64 && octet <= 127);
  }
});

const DAY_MS = 86_400_000;

function shareKey(extra: Partial<{ maxBudget: string; budgetDuration: string; spend: string; spendResetAt: Date | null }> = {}) {
  return {
    maxBudget: "20",
    budgetDuration: "30d",
    spend: "4.25",
    spendResetAt: null,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
    ...extra,
  };
}

test("a share budget shows the spend of the current period and when it resets", () => {
  const now = new Date("2026-11-20T12:00:00.000Z");
  assert.deepEqual(shareBudgetUsage(shareKey(), 0, now), {
    spend: 4.25,
    maxBudget: 20,
    boost: 0,
    resetsAt: "2026-12-01T00:00:00.000Z",
  });
  const reset = new Date("2026-11-20T08:00:00.000Z");
  assert.deepEqual(shareBudgetUsage(shareKey({ budgetDuration: "1d", spendResetAt: reset }), 5, now), {
    spend: 4.25,
    maxBudget: 20,
    boost: 5,
    resetsAt: "2026-11-21T08:00:00.000Z",
  });
});

test("a share budget period ends where the gate resets the spend", () => {
  const resetAt = new Date("2026-11-10T00:00:00.000Z");
  const key = shareKey({ budgetDuration: "7d", spendResetAt: resetAt });
  const lastMoment = new Date(resetAt.getTime() + 7 * DAY_MS - 1);
  const boundary = new Date(resetAt.getTime() + 7 * DAY_MS);
  assert.equal(periodElapsed(key.budgetDuration, key.spendResetAt, lastMoment, key.createdAt), false);
  assert.equal(shareBudgetUsage(key, 0, lastMoment)?.spend, 4.25);
  assert.equal(shareBudgetUsage(key, 0, lastMoment)?.resetsAt, boundary.toISOString());
  assert.equal(periodElapsed(key.budgetDuration, key.spendResetAt, boundary, key.createdAt), true);
  assert.deepEqual(shareBudgetUsage(key, 0, boundary), { spend: 0, maxBudget: 20, boost: 0, resetsAt: null });
});

test("a share without a budget has no budget meter", () => {
  const now = new Date("2026-11-20T12:00:00.000Z");
  assert.equal(shareBudgetUsage(shareKey({ maxBudget: "0" }), 0, now), null);
  assert.equal(shareBudgetUsage(null, 0, now), null);
});

test("a share budget meter fills against the budget plus active boosts", () => {
  const now = new Date("2026-11-20T12:00:00.000Z");
  const usage = shareBudgetUsage(shareKey({ spend: "15" }), 10, now);
  assert.ok(usage);
  assert.equal(usageRatio(usage), 0.5);
});
