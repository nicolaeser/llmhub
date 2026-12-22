import { SIGN_IN_BACKUPS_KEPT } from "@/lib/backup/options";
import type { BackupHealth, BackupObject, BackupSettings, BackupState } from "@/types/backup";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const RETRY_MS = [5, 15, 60].map((minutes) => minutes * 60_000);

export const BACKUP_TICK_MS = 300_000;
export const BACKUP_FAILURES_BEFORE_ALERT = 3;

type Timing = Pick<BackupSettings, "interval_hours">;

export function nextBackupAt(state: BackupState, settings: Timing): number {
  const interval = settings.interval_hours * HOUR_MS;
  const planned = state.lastSuccess ? Date.parse(state.lastSuccess.startedAt) + interval : 0;
  if (!state.failures || !state.lastFailure) return planned;
  const retry = RETRY_MS[Math.min(state.failures, RETRY_MS.length) - 1];
  return Math.max(planned, Date.parse(state.lastFailure.at) + Math.min(retry, interval));
}

export function backupDue(state: BackupState, settings: Timing, now: Date): boolean {
  const slack = state.failures ? 0 : BACKUP_TICK_MS;
  return now.getTime() >= nextBackupAt(state, settings) - slack;
}

export function overdue(state: BackupState, settings: Timing, now: Date): boolean {
  const since = Date.parse(state.lastSuccess?.startedAt || state.watchedSince);
  return Number.isFinite(since) && now.getTime() - since > 2 * settings.interval_hours * HOUR_MS + HOUR_MS;
}

export function backupHealth(state: BackupState, settings: Timing & Pick<BackupSettings, "enabled">, now: Date): BackupHealth {
  if (state.running) return "running";
  if (state.failures) return "failing";
  if (!settings.enabled) return "off";
  if (overdue(state, settings, now)) return "overdue";
  return state.lastSuccess ? "healthy" : "waiting";
}

export function alertDue(state: BackupState, settings: Timing, now: Date): boolean {
  if (state.failures < BACKUP_FAILURES_BEFORE_ALERT && !overdue(state, settings, now)) return false;
  return !state.alertedAt || now.getTime() - Date.parse(state.alertedAt) >= DAY_MS;
}

export function expiredBackups(
  objects: readonly BackupObject[],
  ownKeyIds: readonly string[],
  retentionDays: number,
  now: Date,
): BackupObject[] {
  const newestFirst = [...objects].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const own = newestFirst.filter((object) => ownKeyIds.includes(object.keyId));
  const cutoff = now.getTime() - retentionDays * DAY_MS;
  const databases = own.filter((object) => object.kind === "database").slice(1);
  const signIns = own.filter((object) => object.kind === "sign-ins").slice(SIGN_IN_BACKUPS_KEPT);
  return [...databases.filter((object) => Date.parse(object.createdAt) < cutoff), ...signIns];
}
