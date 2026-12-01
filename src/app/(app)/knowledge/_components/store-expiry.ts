import type { VectorStoreView } from "@/types/rag";

const DAY_MS = 86_400_000;

export function expiryPreview(
  editing: Pick<VectorStoreView, "expiresAfterDays" | "expiresAt"> | null,
  days: number | null,
  now: Date,
): Date | null {
  if (!days) return null;
  if (editing && editing.expiresAfterDays === days && editing.expiresAt) return new Date(editing.expiresAt);
  return new Date(now.getTime() + days * DAY_MS);
}

export function meterPercent(used: number, limit: number | null): number | null {
  if (!limit || limit <= 0) return null;
  return Math.min(100, Math.round((used / limit) * 100));
}

export function meterTone(percent: number | null): "accent" | "warning" | "danger" {
  if (percent === null || percent < 80) return "accent";
  return percent >= 100 ? "danger" : "warning";
}
