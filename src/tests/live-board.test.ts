import assert from "node:assert/strict";
import { test } from "bun:test";
import { boardCounts, boardKey, LIVE_BOARD_LINGER_MS, nextLiveBoard } from "@/lib/gateway/request-logs/live-board";
import { blocksRunning, liveRunningOf } from "@/lib/gateway/request-logs/log-live";
import {
  minuteStart,
  PULSE_MINUTE_MS,
  pulseMinutes,
  pulseSeries,
  pulseTotals,
  pulseWindowStart,
} from "@/lib/gateway/request-logs/log-pulse-view";
import { parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import type { LiveBoardTile, LiveOutput, RunningRequest } from "@/types/logs";

const NOW = Date.parse("2026-11-30T12:00:30.000Z");
const NONE: readonly LiveBoardTile[] = [];

function request(id: string, extra: Partial<RunningRequest> = {}): RunningRequest {
  return {
    id,
    startedAt: "2026-11-30T12:00:00.000Z",
    model: "claude-fable-5-2",
    endpoint: "/v1/messages",
    stream: true,
    keyId: "key-a",
    userId: "user-a",
    agent: "claude_code",
    sessionId: "sess-1",
    output: "live",
    ...extra,
  };
}

function text(value: string): LiveOutput {
  return { entries: [{ role: "assistant", kind: "text", text: value }], clipped: false };
}

test("requests of one session share a tile and requests without a session get their own", () => {
  const main = request("r1");
  const helper = request("r2", { startedAt: "2026-11-30T12:00:10.000Z", model: "claude-haiku-5-5" });
  const other = request("r3", { sessionId: "sess-2" });
  const loose = request("r4", { sessionId: "", agent: "" });
  const sameIdOtherKey = request("r5", { keyId: "key-b" });
  const board = nextLiveBoard(NONE, [main, helper, other, loose, sameIdOtherKey], { r2: text("hi") }, NOW);

  assert.deepEqual(
    board.map((tile) => tile.requests.map((item) => item.request.id)),
    [["r1", "r2"], ["r3"], ["r4"], ["r5"]],
  );
  assert.equal(board[0]?.key, boardKey(main));
  assert.equal(board[0]?.last?.request.id, "r2");
  assert.deepEqual(board[0]?.requests[1]?.output, text("hi"));
  assert.equal(board[2]?.sessionId, "");
  assert.deepEqual(boardCounts(board), { generating: 4, waiting: 0 });
});

test("a session keeps its place and its last answer while it waits for the next request", () => {
  const first = request("r1");
  const answer = text("done");
  const started = nextLiveBoard(NONE, [first, request("r9", { sessionId: "sess-2" })], { r1: answer }, NOW);
  const waiting = nextLiveBoard(started, [request("r9", { sessionId: "sess-2" })], {}, NOW + 1_000);

  assert.deepEqual(
    waiting.map((tile) => tile.sessionId),
    ["sess-1", "sess-2"],
  );
  assert.equal(waiting[0]?.idleSinceMs, NOW + 1_000);
  assert.deepEqual(waiting[0]?.requests, []);
  assert.deepEqual(waiting[0]?.last, { request: first, output: answer });
  assert.deepEqual(boardCounts(waiting), { generating: 1, waiting: 1 });

  const next = request("r2", { startedAt: "2026-11-30T12:00:40.000Z" });
  const resumed = nextLiveBoard(waiting, [next, request("r9", { sessionId: "sess-2" })], {}, NOW + 5_000);
  assert.deepEqual(
    resumed.map((tile) => tile.sessionId),
    ["sess-1", "sess-2"],
  );
  assert.equal(resumed[0]?.idleSinceMs, null);
  assert.equal(resumed[0]?.last?.request.id, "r2");
});

test("a waiting session leaves after the linger time and a finished request without a session leaves at once", () => {
  const started = nextLiveBoard(NONE, [request("r1"), request("r2", { sessionId: "" })], {}, NOW);
  const idle = nextLiveBoard(started, [], {}, NOW + 1_000);
  assert.deepEqual(
    idle.map((tile) => tile.sessionId),
    ["sess-1"],
  );

  const almost = nextLiveBoard(idle, [], {}, NOW + LIVE_BOARD_LINGER_MS);
  assert.equal(almost, idle);
  assert.deepEqual(nextLiveBoard(almost, [], {}, NOW + 1_000 + LIVE_BOARD_LINGER_MS), []);
});

test("an unchanged board is returned as is and output is kept across a missing buffer", () => {
  const item = request("r1");
  const answer = text("partial");
  const first = nextLiveBoard(NONE, [item], { r1: answer }, NOW);
  assert.equal(nextLiveBoard(first, [item], { r1: answer }, NOW + 1_000), first);

  const reconnected = nextLiveBoard(first, [item], {}, NOW + 2_000);
  assert.equal(reconnected, first);

  const withheld = nextLiveBoard(first, [{ ...item, output: "withheld" }], {}, NOW + 3_000);
  assert.equal(withheld[0]?.requests[0]?.output, null);

  const grown = nextLiveBoard(first, [item], { r1: text("partial answer") }, NOW + 4_000);
  assert.notEqual(grown, first);
  assert.deepEqual(grown[0]?.last?.output, text("partial answer"));
});

test("running events carry the user so a tile can open its session", () => {
  const parsed = liveRunningOf({
    at: NOW,
    items: [{ id: "r1", startedAt: "2026-11-30T12:00:00.000Z", keyId: "key-a", userId: "user-a", sessionId: "sess-1" }],
  });
  assert.equal(parsed?.items[0]?.userId, "user-a");
  assert.equal(liveRunningOf({ at: NOW, items: [{ id: "r1", startedAt: "2026-11-30T12:00:00.000Z" }] })?.items[0]?.userId, "");
});

test("only filters a running request cannot answer hide the live view", () => {
  assert.equal(blocksRunning(parseLogFilters({ model: "m", keyId: "k", session: "s", from: "2026-11-01" })), false);
  for (const filter of [
    { status: "429" },
    { pii: true },
    { guardrail: "any" },
    { guardrailHit: "rule:test" },
    { label: "team:a" },
    { to: "2026-11-30" },
  ]) {
    assert.equal(blocksRunning(parseLogFilters(filter)), true, JSON.stringify(filter));
  }
});

test("finished requests are counted per minute by outcome", () => {
  const minute = minuteStart(NOW);
  const row = (offsetMs: number, status: number, completionTokens = 10) => ({
    createdMs: minute + offsetMs,
    status,
    promptTokens: 100,
    completionTokens,
    cost: 0.5,
  });
  const minutes = pulseMinutes([row(1_000, 200), row(2_000, 429), row(3_000, 499), row(4_000, 502), row(-PULSE_MINUTE_MS, 200, 40)]);

  assert.deepEqual(minutes, [
    { at: minute - PULSE_MINUTE_MS, ok: 1, rejected: 0, failed: 0, inputTokens: 100, outputTokens: 40, cost: 0.5 },
    { at: minute, ok: 1, rejected: 2, failed: 1, inputTokens: 400, outputTokens: 40, cost: 2 },
  ]);
});

test("the chart series has one entry per minute and starts where the data is complete", () => {
  const minute = minuteStart(NOW);
  const minutes = pulseMinutes([{ createdMs: minute - 2 * PULSE_MINUTE_MS, status: 200, promptTokens: 1, completionTokens: 2, cost: 0 }]);
  const series = pulseSeries(minutes, pulseWindowStart(NOW), NOW);
  assert.equal(series.length, 30);
  assert.equal(series.at(-1)?.at, minute);
  assert.equal(series.at(-3)?.ok, 1);
  assert.equal(
    series.reduce((sum, item) => sum + item.ok, 0),
    1,
  );

  const capped = pulseSeries(minutes, minute - 4 * PULSE_MINUTE_MS, NOW);
  assert.deepEqual(
    capped.map((item) => item.at),
    [4, 3, 2, 1, 0].map((back) => minute - back * PULSE_MINUTE_MS),
  );

  const later = pulseSeries(minutes, pulseWindowStart(NOW), NOW + 40 * PULSE_MINUTE_MS);
  assert.equal(
    later.reduce((sum, item) => sum + item.ok, 0),
    0,
  );
});

test("recent totals cover the current minute and the four before it", () => {
  const minute = minuteStart(NOW);
  const at = (back: number, status: number) => ({
    createdMs: minute - back * PULSE_MINUTE_MS,
    status,
    promptTokens: 10,
    completionTokens: 5,
    cost: 1,
  });
  const minutes = pulseMinutes([at(0, 200), at(4, 500), at(4, 404), at(5, 200), at(20, 200)]);
  assert.deepEqual(pulseTotals(minutes, NOW), {
    requests: 3,
    ok: 1,
    rejected: 1,
    failed: 1,
    inputTokens: 30,
    outputTokens: 15,
    cost: 3,
  });
  assert.equal(pulseTotals(minutes, NOW + 30 * PULSE_MINUTE_MS).requests, 0);
});
