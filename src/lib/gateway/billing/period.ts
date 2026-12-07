import { parseBudgetPeriodParts } from "@/lib/utils/budget";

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

export function capExceeded(
  spend: number,
  maxBudget: number,
  extra = 0,
): boolean {
  if (!(maxBudget > 0)) return false;
  return spend >= maxBudget + extra;
}

