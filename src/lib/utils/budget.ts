import type { CostCap } from "@/types/billing";
import type { BudgetMode, CapLink } from "@/types/structure";

export const MAX_BUDGET_AMOUNT = 1_000_000_000;
export const MAX_BUDGET_HOURS = 168;
export const MAX_BUDGET_DAYS = 366;
export const MAX_BOOST_HOURS = 720;
export const MAX_OVERRUN_PCT = 100;
export const BUDGET_MODES = ["soft", "hard"] as const satisfies readonly BudgetMode[];

export type BudgetPeriodParts = {
  unit: "hour" | "day";
  count: number;
};

export function budgetPeriod(value: string): string | null {
  const raw = value.trim().toLowerCase();
  if (!raw) return "";
  if (raw === "hourly" || raw === "1h") return "1h";
  if (raw === "daily" || raw === "1d") return "1d";
  if (raw === "weekly" || raw === "7d") return "7d";
  if (raw === "monthly" || raw === "1mo" || raw === "30d") return "30d";
  const hourMatch = /^(\d{1,3})h$/.exec(raw);
  if (hourMatch) {
    const hours = Number(hourMatch[1]);
    return hours >= 1 && hours <= MAX_BUDGET_HOURS ? `${hours}h` : null;
  }
  const dayMatch = /^(\d{1,3})d$/.exec(raw);
  if (dayMatch) {
    const days = Number(dayMatch[1]);
    return days >= 1 && days <= MAX_BUDGET_DAYS ? `${days}d` : null;
  }
  return null;
}

export function parseBudgetPeriodParts(period: string): BudgetPeriodParts | null {
  const normalized = budgetPeriod(period);
  if (!normalized) return null;
  if (normalized.endsWith("h")) {
    return { unit: "hour", count: Number(normalized.slice(0, -1)) };
  }
  if (normalized.endsWith("d")) {
    return { unit: "day", count: Number(normalized.slice(0, -1)) };
  }
  return null;
}

export function exhaustionParts(daysToExhaust: number): BudgetPeriodParts {
  const safeDays = Number.isFinite(daysToExhaust) ? Math.max(0, daysToExhaust) : 0;
  if (safeDays < 1) {
    const rawHours = safeDays * 24;
    if (rawHours < 1) return { unit: "hour", count: 0 };
    const rounded = Math.round(rawHours);
    if (rounded < 24) return { unit: "hour", count: rounded };
  }
  return { unit: "day", count: Math.max(1, Math.ceil(safeDays)) };
}

export function budgetAmount(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > MAX_BUDGET_AMOUNT) return null;
  return Math.round(n * 100) / 100;
}

export function budgetMode(value: unknown): BudgetMode {
  return value === "hard" ? "hard" : "soft";
}

export function parseBudgetMode(value: unknown): BudgetMode | null {
  return BUDGET_MODES.find((mode) => mode === value) ?? null;
}

export function overrunPercent(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_OVERRUN_PCT ? n : undefined;
}

export function budgetCeiling(limit: number, mode: BudgetMode, overrunPct: number | null): number | null {
  if (mode === "hard") return limit;
  return overrunPct == null ? null : limit * (1 + overrunPct / 100);
}

export function tighterCap(current: CostCap | null, next: CostCap): CostCap {
  return current && current.limit <= next.limit ? current : next;
}

export function capConflict(cap: number, ancestors: CapLink[]): CapLink | null {
  if (!(cap > 0)) return null;
  return ancestors.find((link) => link.cap > 0 && cap > link.cap) ?? null;
}

export function headroom(chain: CapLink[]): { amount: number; link: CapLink } | null {
  let best: { amount: number; link: CapLink } | null = null;
  for (const link of chain) {
    if (!(link.cap > 0)) continue;
    const amount = Math.max(0, link.cap + link.boost - link.spend);
    if (!best || amount < best.amount) best = { amount, link };
  }
  return best;
}

export const BUDGET_WARNING_RATIO = 0.8;
export const BUDGET_DANGER_RATIO = 0.95;

export function meterColor(ratio: number): "accent" | "warning" | "danger" {
  if (ratio >= BUDGET_DANGER_RATIO) return "danger";
  if (ratio >= BUDGET_WARNING_RATIO) return "warning";
  return "accent";
}
