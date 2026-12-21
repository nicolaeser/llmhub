import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import db from "@/lib/db/prisma";
import { money } from "@/lib/utils/money";
import { CHAT_AGENT, CHAT_ENDPOINT } from "@/lib/chat/constants";
import type { JsonMap } from "@/types/gateway";

export const CHAT_COST_WAIT_MS = 3_000;
export const CHAT_COST_POLL_MS = 150;
const MAX_TURN_ROWS = 500;

export type TurnLogRow = { endpoint: string; cost: number; promptTokens: number; completionTokens: number; cacheReadTokens: number };

export type TurnCost = { costUsd: number | null; usage: JsonMap | null };

type TurnScope = { userId: string; conversationId: string; after: Date | null };

async function turnRows(scope: TurnScope): Promise<TurnLogRow[]> {
  let query = db.orm.public.RequestLog.where({ userId: scope.userId, sessionId: scope.conversationId, agent: CHAT_AGENT });
  if (scope.after) {
    const after = scope.after;
    query = query.where((row) => row.createdAt.gt(after));
  }
  const rows = await query.select("endpoint", "cost", "promptTokens", "completionTokens", "cacheReadTokens").limit(MAX_TURN_ROWS).all();
  return rows.map((row) => ({ ...row, cost: money(row.cost) }));
}

export async function turnLogFloor(userId: string, conversationId: string): Promise<Date | null> {
  const row = await db.orm.public.RequestLog.where({ userId, sessionId: conversationId, agent: CHAT_AGENT })
    .select("createdAt")
    .orderBy((log) => log.createdAt.desc())
    .first();
  return row?.createdAt ?? null;
}

export function summarizeTurn(rows: readonly TurnLogRow[], expectedRounds: number): TurnCost {
  const rounds = rows.filter((row) => row.endpoint === CHAT_ENDPOINT);
  const complete = rounds.length >= Math.max(1, expectedRounds);
  const cost = rows.reduce((sum, row) => sum + row.cost, 0);
  const prompt = rounds.reduce((sum, row) => sum + row.promptTokens, 0);
  const completion = rounds.reduce((sum, row) => sum + row.completionTokens, 0);
  const cached = rounds.reduce((sum, row) => sum + row.cacheReadTokens, 0);
  return {
    costUsd: complete && Number.isFinite(cost) ? cost : null,
    usage:
      prompt + completion > 0
        ? {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            prompt_tokens_details: { cached_tokens: cached },
          }
        : null,
  };
}

export async function turnCost(scope: TurnScope & { expectedRounds: number; waitMs?: number }): Promise<TurnCost> {
  const deadline = Date.now() + (scope.waitMs ?? CHAT_COST_WAIT_MS);
  for (;;) {
    const summary = summarizeTurn(await turnRows(scope), scope.expectedRounds);
    if (summary.costUsd !== null || Date.now() >= deadline) return summary;
    await sleep(CHAT_COST_POLL_MS);
  }
}
