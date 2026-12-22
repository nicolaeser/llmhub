import "server-only";

import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { backupHealth, nextBackupAt } from "@/lib/backup/schedule";
import { DEFAULT_BACKUPS, normalizeBackups } from "@/lib/backup/settings";
import { readBackupState } from "@/lib/backup/state";
import { backupRuntime, ownKeyIds } from "@/lib/backup/storage";
import { requestBackup } from "@/lib/backup/trigger";
import { probeStorage } from "@/lib/s3/probe";
import { secretChangeState } from "@/lib/secrets/reseal";
import { getEnterprise, patchEnterprise } from "@/lib/settings/enterprise";
import { backupSettingsInputSchema } from "@/schemas/settings";
import type { AuthenticatedSession } from "@/types/auth";
import type { BackupSecretView, BackupSettings, BackupSettingsInput, BackupState, BackupsView } from "@/types/backup";
import type { S3ProbeResult } from "@/types/s3";

const DAY_MS = 86_400_000;

function withoutSecret(settings: BackupSettings): Omit<BackupSettings, "secret_access_key"> {
  return {
    enabled: settings.enabled,
    interval_hours: settings.interval_hours,
    retention_days: settings.retention_days,
    include_content: settings.include_content,
    storage: settings.storage,
    access_key_id: settings.access_key_id,
  };
}

async function secretView(state: BackupState, settings: BackupSettings): Promise<BackupSecretView> {
  const [current, ...previous] = ownKeyIds();
  const change = previous.length ? await secretChangeState() : null;
  const reencrypted = change?.current === current && previous.every((id) => change.previous.includes(id));
  const old = state.objects.filter((object) => object.kind === "database" && previous.includes(object.keyId));
  const newest = old.reduce((latest, object) => Math.max(latest, Date.parse(object.createdAt)), 0);
  return {
    previous: previous.length,
    reencrypted,
    unreadable: reencrypted ? change.unreadable : 0,
    backupsWithPrevious: old.length,
    neededUntil: newest ? new Date(newest + settings.retention_days * DAY_MS).toISOString() : null,
    removable: previous.length > 0 && reencrypted && old.length === 0,
  };
}

async function view(session: AuthenticatedSession, settings: BackupSettings): Promise<BackupsView> {
  const state = await readBackupState();
  const canManage = hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE);
  const [current] = ownKeyIds();
  const now = new Date();
  return {
    settings: { ...withoutSecret(settings), access_key_id: canManage ? settings.access_key_id : "" },
    secretKeySet: Boolean(settings.secret_access_key),
    storageReady: backupRuntime(settings) !== null,
    health: backupHealth(state, settings, now),
    running: state.running,
    lastSuccess: state.lastSuccess,
    lastFailure: state.lastFailure,
    nextAt: settings.enabled ? new Date(Math.max(now.getTime(), nextBackupAt(state, settings))).toISOString() : null,
    pruneFailed: state.pruneFailed,
    backups: state.objects
      .filter((object) => object.kind === "database")
      .map(({ name, createdAt, keyId, bytes }) => ({ name, createdAt, keyId, bytes, previousSecret: keyId !== current })),
    signInsSavedAt: state.signIns?.savedAt ?? null,
    secret: await secretView(state, settings),
    canManage,
  };
}

function parseInput(raw: unknown): BackupSettingsInput {
  const parsed = backupSettingsInputSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

function sameTarget(a: BackupSettings["storage"], b: BackupSettings["storage"]): boolean {
  return a.bucket === b.bucket && a.endpoint === b.endpoint && a.region === b.region;
}

export function nextBackupSettings(input: BackupSettingsInput, previous: BackupSettings): BackupSettings {
  const next = normalizeBackups(input);
  const keepSecret = !next.secret_access_key && next.access_key_id === previous.access_key_id && sameTarget(next.storage, previous.storage);
  return keepSecret ? { ...next, secret_access_key: previous.secret_access_key } : next;
}

async function storedSettings(): Promise<BackupSettings> {
  return (await getEnterprise()).backups ?? DEFAULT_BACKUPS;
}

export async function loadBackups(): Promise<BackupsView> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_READ);
  return view(session, await storedSettings());
}

export async function saveBackups(raw: unknown): Promise<BackupsView> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const previous = await storedSettings();
  const next = nextBackupSettings(parseInput(raw), previous);
  if (next.enabled && !backupRuntime(next)) throw new Error("BACKUP_STORAGE_REQUIRED");
  const saved = await patchEnterprise({ backups: next });
  await writeAudit({
    actor: session.user.id,
    action: "settings.backups",
    objectType: "enterprise",
    objectId: "enterprise",
    before: withoutSecret(previous),
    after: { ...withoutSecret(next), secretKeyChanged: next.secret_access_key !== previous.secret_access_key },
  });
  return view(session, saved.backups ?? next);
}

export async function testBackups(raw: unknown): Promise<S3ProbeResult> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const settings = nextBackupSettings(parseInput(raw), await storedSettings());
  if (!settings.access_key_id || !settings.secret_access_key) return { ok: false, code: "KEYS_MISSING", step: null, status: null };
  const runtime = backupRuntime(settings);
  if (!runtime) return { ok: false, code: "BUCKET_MISSING", step: null, status: null };
  const result = await probeStorage(runtime);
  await writeAudit({
    actor: session.user.id,
    action: "settings.backups_test",
    objectType: "enterprise",
    objectId: "enterprise",
    after: { endpoint: runtime.endpoint, bucket: runtime.bucket, ok: result.ok, ...(result.ok ? {} : { code: result.code }) },
  });
  return result;
}

export async function startBackup(): Promise<BackupsView> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const settings = await storedSettings();
  if (!backupRuntime(settings)) throw new Error("BACKUP_STORAGE_REQUIRED");
  if ((await readBackupState()).running) throw new Error("BACKUP_RUNNING");
  await requestBackup();
  await writeAudit({ actor: session.user.id, action: "backup.requested", objectType: "enterprise", objectId: "enterprise" });
  const current = await view(session, settings);
  return { ...current, health: "running", running: current.running ?? { startedAt: new Date().toISOString(), trigger: "manual" } };
}
