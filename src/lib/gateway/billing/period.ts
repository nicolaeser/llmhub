import { parseBudgetPeriodParts } from "@/lib/utils/budget";
import { money } from "@/lib/utils/money";
import type { SpendHolder } from "@/types/billing";

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export function parseBudgetDurationMs(duration: string): number | null {
  const parts = parseBudgetPeriodParts(duration);
  if (!parts) return null;
  return parts.count * (parts.unit === "hour" ? MS_PER_HOUR : MS_PER_DAY);
}

export function periodElapsed(
  duration: string,
  resetAt: Date | null | undefined,
  now: Date,
  createdAt?: Date | null,
): boolean {
  const windowMs = parseBudgetDurationMs(duration);
  if (windowMs == null) return false;
  const start = resetAt ?? createdAt ?? now;
  return now.getTime() - start.getTime() >= windowMs;
}

export type PeriodSpend = { spend: number; resetsAt: string | null };

export function periodSpend(
  holder: Pick<SpendHolder, "spend" | "budgetDuration" | "spendResetAt" | "createdAt">,
  now: Date,
): PeriodSpend {
  if (periodElapsed(holder.budgetDuration, holder.spendResetAt, now, holder.createdAt)) {
    return { spend: 0, resetsAt: null };
  }
  const windowMs = parseBudgetDurationMs(holder.budgetDuration);
  const start = holder.spendResetAt ?? holder.createdAt;
  return {
    spend: money(holder.spend),
    resetsAt: windowMs == null ? null : new Date(start.getTime() + windowMs).toISOString(),
  };
}

export function capExceeded(
  spend: number,
  maxBudget: number,
  extra = 0,
): boolean {
  if (!(maxBudget > 0)) return false;
  return spend >= maxBudget + extra;
}

