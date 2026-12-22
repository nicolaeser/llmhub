import { BACKUP_INTERVALS_HOURS, BACKUP_RETENTION_DEFAULT_DAYS, BACKUP_RETENTION_MAX_DAYS, DEFAULT_BACKUP_PREFIX } from "@/lib/backup/options";
import { asBool, asNumber, asRecord, asString } from "@/lib/gateway/core";
import { S3_ADDRESSING, S3_PRESET_IDS } from "@/lib/s3/presets";
import type { BackupSettings, BackupStorage } from "@/types/backup";

const DEFAULT_STORAGE: BackupStorage = {
  preset: "aws",
  bucket: "",
  region: "us-east-1",
  endpoint: "",
  prefix: DEFAULT_BACKUP_PREFIX,
  addressing: "auto",
};

const DEFAULT_INTERVAL_HOURS = 24;

export function normalizeBackupStorage(raw: unknown): BackupStorage {
  const rec = asRecord(raw) ?? {};
  return {
    preset: S3_PRESET_IDS.find((id) => id === rec.preset) ?? DEFAULT_STORAGE.preset,
    bucket: asString(rec.bucket).trim(),
    region: asString(rec.region, DEFAULT_STORAGE.region).trim(),
    endpoint: asString(rec.endpoint).trim(),
    prefix: asString(rec.prefix).trim() || DEFAULT_BACKUP_PREFIX,
    addressing: S3_ADDRESSING.find((mode) => mode === rec.addressing) ?? DEFAULT_STORAGE.addressing,
  };
}

export function normalizeBackups(raw: unknown): BackupSettings {
  const rec = asRecord(raw) ?? {};
  const interval = asNumber(rec.interval_hours, DEFAULT_INTERVAL_HOURS);
  const retention = Math.trunc(asNumber(rec.retention_days, BACKUP_RETENTION_DEFAULT_DAYS));
  return {
    enabled: asBool(rec.enabled, false),
    interval_hours: BACKUP_INTERVALS_HOURS.find((hours) => hours === interval) ?? DEFAULT_INTERVAL_HOURS,
    retention_days: Math.min(BACKUP_RETENTION_MAX_DAYS, Math.max(1, retention)),
    include_content: asBool(rec.include_content, false),
    storage: normalizeBackupStorage(rec.storage),
    access_key_id: asString(rec.access_key_id).trim(),
    secret_access_key: asString(rec.secret_access_key).trim(),
  };
}

export const DEFAULT_BACKUPS: BackupSettings = normalizeBackups({});
