import type { LiveBoardRequest, LiveBoardTile, LiveOutput, RunningRequest } from "@/types/logs";

export const LIVE_BOARD_LINGER_MS = 30_000;

export function boardKey(request: Pick<RunningRequest, "id" | "sessionId" | "keyId" | "userId">): string {
  return request.sessionId
    ? `session:${request.sessionId}\u0000${request.keyId}\u0000${request.userId}`
    : `request:${request.id}`;
}

function sameRequests(left: readonly LiveBoardRequest[], right: readonly LiveBoardRequest[]): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => item.request === right[index]?.request && item.output === right[index]?.output)
  );
}

function newest(requests: readonly LiveBoardRequest[]): LiveBoardRequest | null {
  return requests.reduce<LiveBoardRequest | null>(
    (latest, item) => (!latest || item.request.startedAt >= latest.request.startedAt ? item : latest),
    null,
  );
}

function runningTile(
  key: string,
  previous: LiveBoardTile | undefined,
  running: readonly RunningRequest[],
  output: Record<string, LiveOutput>,
): LiveBoardTile {
  const known = new Map(previous?.requests.map((item) => [item.request.id, item]));
  const requests = running.map((request) => {
    const before = known.get(request.id);
    const next = output[request.id] ?? (request.output === "live" ? (before?.output ?? null) : null);
    return before && before.request === request && before.output === next ? before : { request, output: next };
  });
  if (previous && previous.idleSinceMs === null && sameRequests(previous.requests, requests)) return previous;
  const first = running[0];
  return {
    key,
    sessionId: first?.sessionId ?? "",
    keyId: first?.keyId ?? "",
    userId: first?.userId ?? "",
    agent: running.find((request) => request.agent)?.agent ?? previous?.agent ?? "",
    requests,
    last: newest(requests),
    idleSinceMs: null,
  };
}

function idleTile(previous: LiveBoardTile, nowMs: number): LiveBoardTile | null {
  if (!previous.sessionId) return null;
  const idleSinceMs = previous.idleSinceMs ?? nowMs;
  if (nowMs - idleSinceMs >= LIVE_BOARD_LINGER_MS) return null;
  if (previous.idleSinceMs !== null) return previous;
  return { ...previous, requests: [], idleSinceMs };
}

export function nextLiveBoard(
  previous: readonly LiveBoardTile[],
  running: readonly RunningRequest[],
  output: Record<string, LiveOutput>,
  nowMs: number,
): readonly LiveBoardTile[] {
  const groups = new Map<string, RunningRequest[]>();
  for (const request of running) {
    const key = boardKey(request);
    const group = groups.get(key);
    if (group) group.push(request);
    else groups.set(key, [request]);
  }
  const next: LiveBoardTile[] = [];
  for (const tile of previous) {
    const group = groups.get(tile.key);
    groups.delete(tile.key);
    const kept = group ? runningTile(tile.key, tile, group, output) : idleTile(tile, nowMs);
    if (kept) next.push(kept);
  }
  for (const [key, group] of groups) next.push(runningTile(key, undefined, group, output));
  const unchanged = next.length === previous.length && next.every((tile, index) => tile === previous[index]);
  return unchanged ? previous : next;
}

export function boardCounts(board: readonly LiveBoardTile[]): { generating: number; waiting: number } {
  const generating = board.filter((tile) => tile.idleSinceMs === null).length;
  return { generating, waiting: board.length - generating };
}
