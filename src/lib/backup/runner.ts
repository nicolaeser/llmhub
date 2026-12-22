import "server-only";

import { fireAlert } from "@/lib/alerts/notify";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { BackupError, backupErrorCode } from "@/lib/backup/errors";
import { encryptBackup } from "@/lib/backup/format";
import { BACKUP_LEASE } from "@/lib/backup/options";
import { dumpDatabase } from "@/lib/backup/postgres";
import { alertDue, backupDue, expiredBackups } from "@/lib/backup/schedule";
import { DEFAULT_BACKUPS } from "@/lib/backup/settings";
import { readSignIns, uploadSignIns } from "@/lib/backup/sign-ins";
import { readBackupState, writeBackupState } from "@/lib/backup/state";
import { backupName, backupRuntime, deleteBackupObject, listBackups, ownKeyIds } from "@/lib/backup/storage";
import { env } from "@/lib/env";
import { acquireLease, releaseLease, renewLease } from "@/lib/jobs/lease";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { s3UploadStream } from "@/lib/s3/upload";
import { getEnterprise } from "@/lib/settings/enterprise";
import type { BackupSettings, BackupState, BackupTick, BackupTrigger } from "@/types/backup";
import type { S3Runtime } from "@/types/s3";

const LEASE_MS = 5 * 60_000;
const RENEW_MS = 60_000;

type Run = { settings: BackupSettings; runtime: S3Runtime; state: BackupState; signal: AbortSignal };

async function withLease(work: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
  let token = await acquireLease(BACKUP_LEASE, LEASE_MS);
  if (!token) return false;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const renew = setInterval(() => {
    const held = token;
    if (!held) return;
    void renewLease(BACKUP_LEASE, held, LEASE_MS).then(
      (next) => {
        token = next;
        if (!next) stop();
      },
      (err) => logger.warn("backup.lease_renew_failed", errorFields(err)),
    );
  }, RENEW_MS);
  process.once("SIGTERM", stop);
  try {
    await work(controller.signal);
  } finally {
    clearInterval(renew);
    process.off("SIGTERM", stop);
    if (token) await releaseLease(BACKUP_LEASE, token).catch((err) => logger.warn("backup.release_failed", errorFields(err)));
  }
  return true;
}

async function createBackup({ settings, runtime, state, signal }: Run, trigger: BackupTrigger, startedAt: Date): Promise<string> {
  const name = backupName("database", startedAt);
  const dump = dumpDatabase({ databaseUrl: env.DATABASE_URL, includeContent: settings.include_content, signal });
  const upload = await s3UploadStream(runtime, name, encryptBackup("database", dump), { contentType: "application/octet-stream" });
  state.objects = await listBackups(runtime);
  if (state.objects.find((object) => object.name === name)?.bytes !== upload.bytes) throw new BackupError("INCOMPLETE_UPLOAD");
  state.lastSuccess = {
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    name,
    bytes: upload.bytes,
    includesContent: settings.include_content,
    trigger,
  };
  state.failures = 0;
  state.lastFailure = null;
  state.alertedAt = "";
  logger.info("backup.completed", { name, bytes: upload.bytes, durationMs: Date.now() - startedAt.getTime(), trigger });
  return name;
}

async function runDatabaseBackup(run: Run, trigger: BackupTrigger): Promise<Pick<BackupTick, "created" | "failed">> {
  const { state, signal } = run;
  const startedAt = new Date();
  state.running = { startedAt: startedAt.toISOString(), trigger };
  await writeBackupState(state);
  try {
    return { created: await createBackup(run, trigger, startedAt), failed: "" };
  } catch (err) {
    if (signal.aborted) {
      logger.warn("backup.interrupted", { trigger });
      return { created: "", failed: "INTERRUPTED" };
    }
    const code = backupErrorCode(err);
    state.failures += 1;
    state.lastFailure = { at: new Date().toISOString(), code };
    logger.error("backup.failed", { code, attempt: state.failures, trigger, ...errorFields(err) });
    return { created: "", failed: code };
  } finally {
    state.running = null;
    await writeBackupState(state);
  }
}

async function pruneBackups({ settings, runtime, state }: Run, now: Date): Promise<number> {
  let pruned = 0;
  state.pruneFailed = false;
  for (const object of expiredBackups(state.objects, ownKeyIds(), settings.retention_days, now)) {
    try {
      await deleteBackupObject(runtime, object.name);
      state.objects = state.objects.filter((kept) => kept.name !== object.name);
      pruned += 1;
    } catch (err) {
      state.pruneFailed = true;
      logger.warn("backup.prune_failed", { name: object.name, code: backupErrorCode(err), ...errorFields(err) });
      break;
    }
  }
  return pruned;
}

async function saveSignIns({ runtime, state }: Run, now: Date): Promise<number> {
  try {
    const { files, fingerprint } = await readSignIns();
    if (!files.length || fingerprint === state.signIns?.fingerprint) return 0;
    const name = await uploadSignIns(runtime, files, now);
    state.signIns = { fingerprint, savedAt: now.toISOString() };
    state.objects = await listBackups(runtime);
    logger.info("backup.sign_ins_saved", { name, count: files.length });
    return files.length;
  } catch (err) {
    logger.warn("backup.sign_ins_failed", { code: backupErrorCode(err), ...errorFields(err) });
    return 0;
  }
}

async function alertUnhealthy({ settings, state }: Run, now: Date): Promise<void> {
  if (!settings.enabled || !alertDue(state, settings, now)) return;
  state.alertedAt = now.toISOString();
  const code = state.lastFailure?.code ?? "FAILED";
  const last = state.lastSuccess?.startedAt ?? "never";
  await fireAlert("backup_failed", `database backup is failing or overdue (${code}), last success ${last}`, {
    type: "backup_failed",
    params: {},
    target: { kind: "settings", id: "backups" },
    audience: { kind: "permission", permission: PERMISSIONS.SETTINGS_READ, orgId: null, platformOnly: true },
    dedupeKey: `backup_failed:${now.toISOString().slice(0, 10)}`,
  });
}

export async function runBackupTick(trigger: BackupTrigger = "schedule", now = new Date()): Promise<BackupTick> {
  const tick: BackupTick = { created: "", pruned: 0, signIns: 0, failed: "", skipped: "" };
  const settings = (await getEnterprise()).backups ?? DEFAULT_BACKUPS;
  if (trigger === "schedule" && !settings.enabled) return { ...tick, skipped: "disabled" };
  const runtime = backupRuntime(settings);
  if (!runtime) return { ...tick, skipped: "storage" };
  const ran = await withLease(async (signal) => {
    const state = await readBackupState();
    const run: Run = { settings, runtime, state, signal };
    if (state.running) logger.warn("backup.interrupted", { startedAt: state.running.startedAt });
    state.running = null;
    if (!state.watchedSince) state.watchedSince = now.toISOString();
    if (trigger !== "schedule" || backupDue(state, settings, now)) Object.assign(tick, await runDatabaseBackup(run, trigger));
    else tick.skipped = "not_due";
    if (signal.aborted) return;
    tick.signIns = await saveSignIns(run, now);
    if (tick.created || tick.signIns) tick.pruned = await pruneBackups(run, now);
    await alertUnhealthy(run, now);
    await writeBackupState(state);
  });
  return ran ? tick : { ...tick, skipped: "busy" };
}

export async function backupRunning(): Promise<boolean> {
  return (await readBackupState()).running !== null;
}

export function logBackupTick(tick: BackupTick): void {
  if (tick.created || tick.failed || tick.pruned || tick.signIns) logger.info("backup.tick", tick);
}
