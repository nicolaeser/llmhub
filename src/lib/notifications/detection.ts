import "server-only";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { Condition } from "@/lib/db/types";
import db from "@/lib/db/prisma";
import { getAlertState, saveAlertState } from "@/lib/settings/enterprise";
import type { AlertStateKind } from "@/types/alerts";

const BASELINE = "__baseline";

export const DEFAULT_LIMIT_THRESHOLDS = [80, 90, 100] as const;

export type DetectionState = { state: Record<string, string>; first: boolean };

export async function loadDetectionState(kind: AlertStateKind): Promise<DetectionState> {
  const state = await getAlertState(kind);
  return { state, first: !(BASELINE in state) };
}

export async function storeDetectionState(
  kind: AlertStateKind,
  previous: Record<string, string>,
  next: Record<string, string>,
): Promise<void> {
  const value = { ...next, [BASELINE]: "1" };
  const same =
    Object.keys(value).length === Object.keys(previous).length &&
    Object.entries(value).every(([key, entry]) => previous[key] === entry);
  if (!same) await saveAlertState(kind, value);
}

export function thresholdList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const list = [...new Set(value.filter((entry): entry is number => Number.isInteger(entry) && entry >= 1 && entry <= 100))];
  return list.length ? list.sort((a, b) => a - b) : null;
}

export function highestCrossed(pct: number, thresholds: readonly number[]): number | null {
  let highest: number | null = null;
  for (const threshold of thresholds) if (pct >= threshold && (highest === null || threshold > highest)) highest = threshold;
  return highest;
}

export async function userThresholds(
  userIds: readonly string[],
): Promise<Map<string, { budget: number[] | null; limit: number[] | null }>> {
  if (!userIds.length) return new Map();
  const ids = [...userIds];
  const rows = await db.orm.public.NotificationSettings.where((row) => row.userId.in(ids))
    .select("userId", "budgetThresholds", "limitThresholds")
    .all();
  return new Map(
    rows.map((row) => [
      row.userId,
      { budget: thresholdList(row.budgetThresholds), limit: thresholdList(row.limitThresholds) },
    ]),
  );
}

export function accountLabel(account: string | null | undefined): string {
  const value = (account ?? "").trim();
  if (!value) return "";
  const name = value.includes("@") ? value.slice(0, value.indexOf("@")) : value;
  const shown = name.slice(0, Math.min(2, Math.max(1, name.length - 1)));
  return `${shown}***`;
}

export function clampText(value: string | null | undefined, max = 80): string {
  const printable = Array.from(value ?? "", (char) => (char < " " || char === "\u007f" ? " " : char)).join("");
  return printable.replace(/\s+/g, " ").trim().slice(0, max);
}

export type Cursor = { at: Date; id: string };

export function parseCursor(value: string | undefined): Cursor | null {
  if (!value) return null;
  const [at, id = ""] = value.split("|");
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? null : { at: date, id };
}

export function formatCursor(cursor: Cursor): string {
  return `${cursor.at.toISOString()}|${cursor.id}`;
}

type CursorRow = {
  createdAt: { gt(value: Date): Condition; eq(value: Date): Condition };
  id: { gt(value: string): Condition };
};

export function afterCursor(cursor: Cursor) {
  return (row: CursorRow): Condition =>
    or(row.createdAt.gt(cursor.at), and(row.createdAt.eq(cursor.at), row.id.gt(cursor.id)));
}
