import "server-only";
import prisma from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { spendScope } from "@/lib/auth/scope";
import { minuteStart, PULSE_MINUTE_MS, pulseMinutes, pulseWindowStart } from "@/lib/gateway/request-logs/log-pulse-view";
import { OUTSIDE_CONNECT, parseLogFilters, requestLogWhere } from "@/lib/gateway/request-logs/request-log-query";
import { money } from "@/lib/utils/money";
import type { LogPulse } from "@/types/logs";

export const PULSE_ROW_CAP = 5_000;

export async function loadLogPulse(input?: { filters?: unknown }): Promise<LogPulse> {
  const now = Date.now();
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const from = pulseWindowStart(now);
  const rows = await prisma.requestLog.findMany({
    where: {
      AND: [
        requestLogWhere(parseLogFilters(input?.filters), spendScope(session)),
        OUTSIDE_CONNECT,
        { createdAt: { gte: new Date(from) } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: PULSE_ROW_CAP,
    select: { createdAt: true, status: true, promptTokens: true, completionTokens: true, cost: true },
  });
  const oldest = rows.at(-1)?.createdAt.getTime() ?? from;
  const complete = rows.length < PULSE_ROW_CAP ? from : minuteStart(oldest) + PULSE_MINUTE_MS;
  return {
    at: now,
    from: complete,
    minutes: pulseMinutes(
      rows.map((row) => ({
        createdMs: row.createdAt.getTime(),
        status: row.status,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        cost: money(row.cost),
      })),
    ).filter((minute) => minute.at >= complete),
  };
}
