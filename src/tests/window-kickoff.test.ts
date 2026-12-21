import { gateway, resetGateway } from "./support/gateway-harness";
import { recordedDb, type DbCall } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";
import { limitSnapshotModel, seedSnapshot, snapshotRows } from "./support/limit-snapshot-fake";
import assert from "node:assert/strict";
import { test, beforeEach, onTestFinished } from "bun:test";
import { spyDuringTest } from "./support/test-spies";
import { runAsPrincipal } from "@/lib/auth/delegation";
import type { AuthenticatedSession, Permission } from "@/types/auth";
import {
  KICKOFF_IDLE_RETRY_MS,
  KICKOFF_RESET_GRACE_MS,
  KICKOFF_UNSTARTED_SLACK_MS,
  windowKickoffDue,
  windowKickoffSchedule,
} from "@/lib/gateway/routing/quota";
import { sealTokens } from "@/lib/gateway/upstreams/credentials";
import type { JsonMap } from "@/types/gateway";
import type { LimitWindow, SubscriptionLimits } from "@/types/providers";

const ALIAS = "claude-haiku";
const ACCOUNT = "provider-claude-kickoff";
const NOW = Date.parse("2026-10-27T12:00:00Z");
const HOUR = 3_600_000;

type Snapshot = { limits: SubscriptionLimits | null; fetchedAt: Date | null; kickoffAt: Date | null; version: number };

let snapshot: Snapshot;
let kickoffModel = ALIAS;

function window(over: Partial<LimitWindow>): LimitWindow {
  return { scope: "", usedPercent: 0, windowSeconds: 18_000, resetsAt: null, limitReached: false, ...over };
}

function limits(windows: LimitWindow[], fetchedAt = NOW): SubscriptionLimits {
  return {
    plan: "max",
    windows,
    credits: null,
    resetCredits: null,
    extraUsage: null,
    fetchedAt: new Date(fetchedAt).toISOString(),
  };
}

function at(time: number): string {
  return new Date(time).toISOString();
}

function claudeGroup() {
  return {
    alias: ALIAS,
    enabled: true,
    vendor: "anthropic",
    displayName: "",
    strategy: "priority",
    billingMode: "routed",
    priceInput: 0,
    priceOutput: 0,
    priceTimeZone: "UTC",
    priceWindows: [],
    overflowGroup: "",
    numRetries: 0,
    fallbackGroups: [],
    autoRoutes: null,
    deployments: [
      {
        id: `${ALIAS}-route`,
        kind: "claude",
        baseUrl: "",
        model: "claude-haiku-4-5",
        weight: 1,
        costInput: 0,
        costOutput: 0,
        providerId: ACCOUNT,
        provider: {
          id: ACCOUNT,
          kind: "claude",
          baseUrl: "",
          apiKey: "",
          zdr: false,
          retentionDays: null,
          region: "",
          noTraining: false,
          enabled: true,
          restricted: false,
          assignments: [],
          login: { status: "active" },
        },
      },
    ],
  };
}

function messageCalls() {
  return gateway.upstream.filter((call) => call.url.includes("/v1/messages"));
}

beforeEach(() => {
  resetGateway();
  gateway.groups.set(ALIAS, claudeGroup());
  kickoffModel = ALIAS;
  snapshot = {
    limits: limits([
      window({ usedPercent: 40, resetsAt: at(NOW - 2 * 60_000) }),
      window({ usedPercent: 30, windowSeconds: 604_800, resetsAt: at(NOW + 72 * HOUR) }),
    ]),
    fetchedAt: new Date(NOW - 5 * 60_000),
    kickoffAt: null,
    version: 1,
  };
  recordedDb.handlers = {
    AccountRouting: {
      first: () => ({ kickoffModel }),
      all: () => (kickoffModel ? [{ kind: "claude", kickoffModel }] : []),
    },
    ProviderConnection: {
      first: () => ({ id: ACCOUNT, kind: "claude", enabled: true, login: { status: "active" }, limitSnapshot: { ...snapshot } }),
      all: () => [{ id: ACCOUNT, kind: "claude", limitSnapshot: { ...snapshot } }],
    },
    ProviderLimitSnapshot: {
      updateAndCount: (call: DbCall) => {
        const data = call.data as { kickoffAt?: Date };
        if (!data.kickoffAt) return 0;
        if (!matchesWhere({ providerId: ACCOUNT, ...snapshot }, call.where)) return 0;
        snapshot.kickoffAt = data.kickoffAt;
        return 1;
      },
    },
    ProviderLogin: {
      first: () => ({
        providerId: ACCOUNT,
        account: "test-account",
        plan: "Max",
        tokens: sealTokens({ access: "sk-ant-oat-kickoff", refresh: "refresh-test", accountId: "", residency: "" }),
        expiresAt: new Date(Date.now() + HOUR),
        status: "active",
        version: 1,
      }),
    },
  };
  gateway.reply = (call) =>
    call.url.includes("/v1/messages")
      ? Response.json({
          id: "msg_kickoff",
          type: "message",
          role: "assistant",
          model: "claude-haiku-4-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 6, output_tokens: 1 },
        })
      : Response.json({});
});

test("a window is due for a kickoff once its reset has passed, and only once for that reset", () => {
  const reset = NOW - 2 * 60_000;
  const passed = limits([window({ usedPercent: 40, resetsAt: at(reset) })]);
  assert.equal(windowKickoffDue(passed, "claude-haiku-4-5", null, NOW), true);
  assert.equal(windowKickoffDue(passed, "claude-haiku-4-5", reset - HOUR, NOW), true);
  assert.equal(windowKickoffDue(passed, "claude-haiku-4-5", reset + 60_000, NOW), false);
  assert.equal(windowKickoffDue(passed, "claude-haiku-4-5", null, reset + KICKOFF_RESET_GRACE_MS - 1), false);
  const running = limits([window({ usedPercent: 40, resetsAt: at(NOW + HOUR) })]);
  assert.equal(windowKickoffDue(running, "claude-haiku-4-5", null, NOW), false);
});

test("a full window that has not reset blocks the kickoff, even when another window has reset", () => {
  const weeklyFull = limits([
    window({ usedPercent: 100, limitReached: true, resetsAt: at(NOW - 2 * 60_000) }),
    window({ usedPercent: 100, limitReached: true, windowSeconds: 604_800, resetsAt: at(NOW + 48 * HOUR) }),
  ]);
  assert.equal(windowKickoffDue(weeklyFull, "claude-haiku-4-5", null, NOW), false);
  const opusFull = limits([
    window({ usedPercent: 10, resetsAt: at(NOW - 2 * 60_000) }),
    window({ scope: "Opus", usedPercent: 100, limitReached: true, windowSeconds: 604_800, resetsAt: at(NOW + 48 * HOUR) }),
  ]);
  assert.equal(windowKickoffDue(opusFull, "claude-opus-4-1", null, NOW), false);
  assert.equal(windowKickoffDue(opusFull, "claude-haiku-4-5", null, NOW), true);
});

test("an unused plan window without a reset time is started at most once an hour", () => {
  const idle = limits([window({}), window({ scope: "Sonnet", windowSeconds: 604_800 })]);
  assert.equal(windowKickoffDue(idle, "claude-haiku-4-5", null, NOW), true);
  assert.equal(windowKickoffDue(idle, "claude-haiku-4-5", NOW - KICKOFF_IDLE_RETRY_MS + 1, NOW), false);
  assert.equal(windowKickoffDue(idle, "claude-haiku-4-5", NOW - KICKOFF_IDLE_RETRY_MS, NOW), true);
  const sonnetIdle = limits([window({ usedPercent: 20, resetsAt: at(NOW + HOUR) }), window({ scope: "Sonnet" })]);
  assert.equal(windowKickoffDue(sonnetIdle, "claude-sonnet-4-5", null, NOW), false);
});

test("an unused window whose reset moves with every read has not started and is kicked off", () => {
  const unstarted = limits([
    window({ resetsAt: at(NOW + 5 * HOUR) }),
    window({ usedPercent: 30, windowSeconds: 604_800, resetsAt: at(NOW + 72 * HOUR) }),
  ]);
  assert.equal(windowKickoffDue(unstarted, "gpt-5.5", null, NOW), true);
  assert.equal(windowKickoffDue(unstarted, "gpt-5.5", null, NOW + 10 * 60_000), true);
  assert.equal(windowKickoffDue(unstarted, "gpt-5.5", NOW - KICKOFF_IDLE_RETRY_MS + 1, NOW), false);
  assert.equal(windowKickoffDue(unstarted, "gpt-5.5", NOW - 6 * HOUR, NOW), true);
  const started = limits([window({ resetsAt: at(NOW + 5 * HOUR - KICKOFF_UNSTARTED_SLACK_MS - 60_000) })]);
  assert.equal(windowKickoffDue(started, "gpt-5.5", null, NOW), false);
  const used = limits([window({ usedPercent: 1, resetsAt: at(NOW + 5 * HOUR) })]);
  assert.equal(windowKickoffDue(used, "gpt-5.5", null, NOW), false);
  const fromTraffic = { ...unstarted, observedAt: at(NOW + 60_000) };
  assert.equal(windowKickoffDue(fromTraffic, "gpt-5.5", null, NOW + 2 * 60_000), false);
});

test("a read right after the reset still kicks off the next window", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  snapshot.kickoffAt = new Date(NOW - 5 * HOUR - 60_000);
  snapshot.limits = limits(
    [window({ resetsAt: at(NOW + 5 * HOUR - 20_000) }), window({ usedPercent: 30, windowSeconds: 604_800, resetsAt: at(NOW + 72 * HOUR) })],
    NOW - 20_000,
  );
  snapshot.fetchedAt = new Date(NOW - 20_000);
  assert.equal(await runWindowKickoffs(NOW), 1);
  assert.equal(messageCalls().length, 1);
  assert.equal(snapshot.kickoffAt?.getTime(), NOW);
});

test("a poll that replaces the elapsed window keeps the grace period and starts the next window once", async () => {
  const { refreshDueLimits } = await import("@/lib/providers/limit-refresh");
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  const now = Date.now();
  const reset = now - 10_000;
  seedSnapshot(ACCOUNT, {
    limits: limits([window({ usedPercent: 100, limitReached: true, resetsAt: at(reset) })], now - HOUR),
    fetchedAt: new Date(now - HOUR),
    nextAt: new Date(now),
    kickoffAt: new Date(now - 5 * HOUR),
  });
  recordedDb.handlers.ProviderLimitSnapshot = limitSnapshotModel();
  recordedDb.handlers.ProviderConnection = {
    all: () => [{ id: ACCOUNT, kind: "claude", enabled: true, login: { version: 1 }, limitSnapshot: snapshotRows.get(ACCOUNT) }],
  };
  const reply = gateway.reply;
  gateway.reply = (call) => {
    if (call.url.endsWith("/api/oauth/profile")) return Response.json({ account: { has_claude_max: true } });
    if (call.url.endsWith("/api/oauth/usage")) return Response.json({ five_hour: null, seven_day: null });
    return reply(call);
  };
  assert.equal(await refreshDueLimits(now), 1);
  const ready = reset + KICKOFF_RESET_GRACE_MS;
  assert.equal(await runWindowKickoffs(ready - 1), 0);
  const sent = await Promise.all([runWindowKickoffs(ready), runWindowKickoffs(ready)]);
  assert.deepEqual(sent.sort(), [0, 1]);
  assert.equal(await runWindowKickoffs(ready + 60_000), 0);
  assert.equal(messageCalls().length, 1);
});

test("a newer limit observation between the read and claim cancels the pending kickoff", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  recordedDb.handlers.ProviderConnection = {
    all: () => {
      const read = { ...snapshot };
      snapshot.version++;
      snapshot.limits = limits([window({ usedPercent: 10, resetsAt: at(NOW + HOUR) })]);
      return [{ id: ACCOUNT, kind: "claude", limitSnapshot: read }];
    },
  };
  assert.equal(await runWindowKickoffs(NOW), 0);
  assert.equal(messageCalls().length, 0);
  assert.equal(snapshot.kickoffAt, null);
});

test("a retained reset applies only to its model and respects new traffic, other limits and previous kickoffs", () => {
  const model = "gemini-2.5-flash";
  const reset = NOW - 4 * 60_000;
  const options = { kickoffResets: [{ at: reset, scope: model, exactScope: true, windowSeconds: 0 }] };
  const unused = limits([window({ scope: model, exactScope: true, windowSeconds: 0, resetsAt: at(NOW + HOUR) })]);
  assert.equal(windowKickoffDue(unused, model, null, NOW, options), true);
  assert.equal(windowKickoffDue(unused, model + "-lite", null, NOW, options), false);
  assert.equal(windowKickoffDue(unused, model, reset, NOW, options), false);
  assert.equal(windowKickoffDue({ ...unused, observedAt: at(reset + 1) }, model, null, NOW, options), false);
  const full = window({ usedPercent: 100, limitReached: true, windowSeconds: 604_800, resetsAt: at(NOW + HOUR) });
  assert.equal(windowKickoffDue(limits([...unused.windows, full]), model, null, NOW, options), false);
});

test("a known Claude session omitted from a full read starts hourly unless newer traffic arrived", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  snapshot.limits = { ...limits([]), sessionWindow: true, observedAt: at(NOW + 1) };
  assert.equal(await runWindowKickoffs(NOW + 60_000), 0);
  snapshot.limits = { ...limits([]), sessionWindow: true };
  assert.equal(await runWindowKickoffs(NOW + 60_000), 1);
  assert.equal(await runWindowKickoffs(NOW + 120_000), 0);
  assert.equal(messageCalls().length, 1);
});

test("the sweep pings an account whose window reset with the chosen model, once per reset", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  assert.equal(await runWindowKickoffs(NOW), 1);
  const calls = messageCalls();
  assert.equal(calls.length, 1);
  const body = calls[0]!.body as JsonMap;
  assert.equal(body.model, "claude-haiku-4-5");
  assert.match(JSON.stringify(body.messages), /Only reply with ok\./);
  assert.equal(calls[0]!.headers.authorization, "Bearer sk-ant-oat-kickoff");
  assert.equal(snapshot.kickoffAt?.getTime(), NOW);
  for (let wait = 0; wait < 400 && !recordedDb.called("RequestLog", "create").length; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const logged = recordedDb.called("RequestLog", "create").map((call) => call.data as JsonMap);
  assert.ok(logged.some((row) => row.endpoint === "internal:kickoff"));

  assert.equal(await runWindowKickoffs(NOW + 60_000), 0);
  assert.equal(messageCalls().length, 1);
});

test("the sweep leaves accounts alone without a kickoff model, at a limit, or before their reset", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  kickoffModel = "";
  assert.equal(await runWindowKickoffs(NOW), 0);
  kickoffModel = ALIAS;
  snapshot.limits = limits([
    window({ usedPercent: 100, limitReached: true, resetsAt: at(NOW - 2 * 60_000) }),
    window({ usedPercent: 100, limitReached: true, windowSeconds: 604_800, resetsAt: at(NOW + 48 * HOUR) }),
  ]);
  assert.equal(await runWindowKickoffs(NOW), 0);
  snapshot.limits = limits([window({ usedPercent: 40, resetsAt: at(NOW + HOUR) })]);
  assert.equal(await runWindowKickoffs(NOW), 0);
  assert.equal(messageCalls().length, 0);
  assert.equal(snapshot.kickoffAt, null);
});

test("a Claude account whose five hour window is unknown is probed hourly until the answer settles it", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  const week = window({ usedPercent: 30, windowSeconds: 604_800, resetsAt: at(NOW + 72 * HOUR) });
  snapshot.limits = limits([week]);
  snapshot.kickoffAt = new Date(NOW - KICKOFF_IDLE_RETRY_MS + 60_000);
  assert.equal(await runWindowKickoffs(NOW), 0);
  snapshot.kickoffAt = new Date(NOW - KICKOFF_IDLE_RETRY_MS);
  assert.equal(await runWindowKickoffs(NOW), 1);
  assert.equal(messageCalls().length, 1);
  assert.equal(snapshot.kickoffAt?.getTime(), NOW);
  snapshot.kickoffAt = null;
  snapshot.limits = { ...limits([week]), sessionWindow: false };
  assert.equal(await runWindowKickoffs(NOW), 0);
  snapshot.limits = { ...limits([window({ usedPercent: 20, resetsAt: at(NOW + HOUR) }), week]), sessionWindow: true };
  assert.equal(await runWindowKickoffs(NOW), 0);
  snapshot.limits = limits([{ ...week, usedPercent: 100, limitReached: true }]);
  assert.equal(await runWindowKickoffs(NOW), 0);
  assert.equal(messageCalls().length, 1);
});

test("a full model does not block a due kickoff on another deployment of the same account and alias", async () => {
  const { runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  const group = claudeGroup();
  group.deployments.unshift({ ...group.deployments[0], id: "opus-route", model: "claude-opus-5-5" });
  gateway.groups.set(ALIAS, group);
  snapshot.limits = limits([
    window({ resetsAt: at(NOW - 60_000) }),
    window({ scope: "Opus", usedPercent: 100, limitReached: true, resetsAt: at(NOW + HOUR) }),
  ]);
  assert.equal(await runWindowKickoffs(NOW), 1);
  assert.equal(await runWindowKickoffs(NOW + 60_000), 0);
  assert.deepEqual(
    messageCalls().map((call) => (call.body as JsonMap).model),
    ["claude-haiku-4-5"],
  );
});

function operator(permission: Permission, orgId: string | null = null): AuthenticatedSession {
  return {
    error: false,
    sessionId: "session",
    user: { id: "operator", orgId } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions: [permission],
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

test("kickoff diagnostics explain the scheduler's grace, idle retry, traffic and quota decisions", () => {
  const active = limits([window({ usedPercent: 1, resetsAt: at(NOW + HOUR) })]);
  assert.deepEqual(windowKickoffSchedule(active, ALIAS, null, NOW), {
    reason: "running",
    nextAt: NOW + HOUR + KICKOFF_RESET_GRACE_MS,
  });
  const idle = limits([window({})]);
  assert.deepEqual(windowKickoffSchedule(idle, ALIAS, NOW, NOW), { reason: "recent", nextAt: NOW + KICKOFF_IDLE_RETRY_MS });
  assert.equal(windowKickoffSchedule({ ...idle, observedAt: at(NOW + 1) }, ALIAS, null, NOW + 2).reason, "traffic");
  const grace = limits([window({ resetsAt: at(NOW) })]);
  assert.deepEqual(windowKickoffSchedule(grace, ALIAS, null, NOW), { reason: "grace", nextAt: NOW + KICKOFF_RESET_GRACE_MS });
  const limited = limits([window({ usedPercent: 100, resetsAt: at(NOW + HOUR) })]);
  assert.deepEqual(windowKickoffSchedule(limited, ALIAS, null, NOW), {
    reason: "limited",
    nextAt: NOW + HOUR + KICKOFF_RESET_GRACE_MS,
  });
});

test("kickoff inspection only reports successful requests for this account and refuses unauthorized tests", async () => {
  const { loadKickoffDiagnostics, testWindowKickoff } = await import("@/lib/providers/window-kickoff");
  const reader = operator("providers:read");
  const input = { id: ACCOUNT, model: ALIAS, lastAttempt: null };
  await assert.rejects(
    runAsPrincipal(reader, () => testWindowKickoff(input)),
    /FORBIDDEN/,
  );
  await assert.rejects(
    runAsPrincipal(operator("providers:manage", "org"), () => testWindowKickoff(input)),
    /PLATFORM_ONLY/,
  );
  await assert.rejects(
    runAsPrincipal(operator("providers:read", "org"), () => loadKickoffDiagnostics(ACCOUNT)),
    /PLATFORM_ONLY/,
  );
  assert.equal(recordedDb.called("ProviderConnection", "first").length, 0);
  recordedDb.handlers.RequestLog = {
    first: (call) => {
      assert.deepEqual(call.where, [{ providerId: ACCOUNT, endpoint: "internal:kickoff", outcome: "ok" }]);
      return { createdAt: new Date(NOW - HOUR) };
    },
  };
  const view = await runAsPrincipal(reader, () => loadKickoffDiagnostics(ACCOUNT));
  assert.equal(view.lastSuccess, NOW - HOUR);
  assert.equal(view.lastAttempt, null);
  assert.equal(view.model, ALIAS);
  assert.equal(view.reason, "due");
  assert.equal(messageCalls().length, 0);
});

test("manual kickoff and sweep share an atomic claim, meter one request and refuse stale tests", async () => {
  const { testWindowKickoff, runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  spyDuringTest(Date, "now").mockImplementation(() => NOW);
  const input = { id: ACCOUNT, model: ALIAS, lastAttempt: null };
  const send = () => runAsPrincipal(operator("providers:manage"), () => testWindowKickoff(input));
  const results = await Promise.all([send(), send()]);
  assert.deepEqual(results.map((item) => item.result).sort(), ["sent", "skipped"]);
  assert.equal(results.find((item) => item.result === "sent")?.view.lastAttempt, NOW);
  assert.equal(await runWindowKickoffs(NOW + 60_000), 0);
  assert.equal((await send()).result, "skipped");
  assert.equal(messageCalls().length, 1);
  assert.equal(recordedDb.called("RequestLog", "create").length, 1);
  assert.deepEqual(
    recordedDb.called("GatewayAuditLog", "create").map((call) => (call.data as JsonMap).action),
    ["provider.kickoff_test"],
  );
});

test("manual and scheduled kickoffs respect model limits, usage ceilings and active cooldowns", async () => {
  const { testWindowKickoff, runWindowKickoffs } = await import("@/lib/providers/window-kickoff");
  const { recordFailure, resetProviderHealthMemory } = await import("@/lib/gateway/routing/provider-health");
  spyDuringTest(Date, "now").mockImplementation(() => NOW);
  onTestFinished(resetProviderHealthMemory);
  const send = () => runAsPrincipal(operator("providers:manage"), () => testWindowKickoff({ id: ACCOUNT, model: ALIAS, lastAttempt: null }));
  const group = claudeGroup();
  Object.assign(group.deployments[0].provider, { usageCeiling: 25 });
  gateway.groups.set(ALIAS, group);
  assert.equal((await send()).view.reason, "ceiling");
  assert.equal(await runWindowKickoffs(NOW), 0);
  snapshot.limits = limits([window({ usedPercent: 100, resetsAt: at(NOW + HOUR) })]);
  assert.equal((await send()).view.reason, "limited");
  snapshot.limits = limits([window({})]);
  recordFailure(group.deployments[0].id, NOW, NOW + HOUR);
  const held = await send();
  assert.equal(held.result, "skipped");
  assert.equal(held.view.reason, "cooling");
  assert.equal(held.view.nextAt, NOW + HOUR);
  assert.equal(await runWindowKickoffs(NOW), 0);
  kickoffModel = "";
  assert.equal((await send()).view.reason, "off");
  assert.equal(snapshot.kickoffAt, null);
  assert.equal(messageCalls().length, 0);
});

test("the test cannot reach a paused, signed-out, shared or unmapped account", async () => {
  const { testWindowKickoff } = await import("@/lib/providers/window-kickoff");
  const account = { id: ACCOUNT, kind: "claude", enabled: true, login: { status: "active" }, limitSnapshot: snapshot };
  const send = () => runAsPrincipal(operator("providers:manage"), () => testWindowKickoff({ id: ACCOUNT, model: ALIAS, lastAttempt: null }));
  for (const [reason, patch] of [
    ["paused", { enabled: false }],
    ["login", { login: { status: "expired" } }],
    ["shared", { connect: { providerId: ACCOUNT } }],
    ["missing", { limitSnapshot: null }],
    ["unmapped", { id: "another-account" }],
  ] as const) {
    recordedDb.handlers.ProviderConnection = { first: () => ({ ...account, ...patch }) };
    const response = await send();
    assert.equal(response.result, "skipped");
    assert.equal(response.view.reason, reason);
    assert.equal(response.view.canTest, false);
  }
  assert.equal(recordedDb.called("ProviderLimitSnapshot", "updateAndCount").length, 0);
  assert.equal(messageCalls().length, 0);
});

test("an unsuccessful manual kickoff is audited as failed and never reported as a successful start", async () => {
  const { testWindowKickoff } = await import("@/lib/providers/window-kickoff");
  gateway.reply = () => Response.json({ error: { message: "Unavailable" } }, { status: 503 });
  const result = await runAsPrincipal(operator("providers:manage"), () => testWindowKickoff({ id: ACCOUNT, model: ALIAS, lastAttempt: null }));
  assert.equal(result.result, "failed");
  assert.notEqual(result.view.lastAttempt, null);
  assert.equal(result.view.lastSuccess, null);
  const audit = recordedDb.called("GatewayAuditLog", "create")[0]?.data as JsonMap;
  assert.equal(audit.afterJson, JSON.stringify({ model: ALIAS, sent: false }));
});
