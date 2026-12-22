import type { z } from "zod";
import type { BACKUP_ERROR_CODES, BACKUP_KINDS, BACKUP_TRIGGERS } from "@/lib/backup/options";
import type { backupSettingsInputSchema } from "@/schemas/settings";
import type { S3Settings } from "@/types/s3";

export type BackupKind = (typeof BACKUP_KINDS)[number];

export type BackupTrigger = (typeof BACKUP_TRIGGERS)[number];

export type BackupErrorCode = (typeof BACKUP_ERROR_CODES)[number];

export type BackupStorage = Omit<S3Settings, "public_base_url">;

export type BackupSettings = {
  enabled: boolean;
  interval_hours: number;
  retention_days: number;
  include_content: boolean;
  storage: BackupStorage;
  access_key_id: string;
  secret_access_key: string;
};

export type BackupSettingsInput = z.infer<typeof backupSettingsInputSchema>;

export type BackupObject = {
  name: string;
  kind: BackupKind;
  createdAt: string;
  keyId: string;
  bytes: number;
};

export type BackupSuccess = {
  startedAt: string;
  finishedAt: string;
  name: string;
  bytes: number;
  includesContent: boolean;
  trigger: BackupTrigger;
};

export type BackupFailure = { at: string; code: BackupErrorCode };

export type BackupState = {
  objects: BackupObject[];
  running: { startedAt: string; trigger: BackupTrigger } | null;
  lastSuccess: BackupSuccess | null;
  lastFailure: BackupFailure | null;
  failures: number;
  pruneFailed: boolean;
  watchedSince: string;
  alertedAt: string;
  signIns: { fingerprint: string; savedAt: string } | null;
};

export type BackupTick = {
  created: string;
  pruned: number;
  signIns: number;
  failed: BackupErrorCode | "";
  skipped: "" | "disabled" | "storage" | "busy" | "not_due";
};

export type BackupHealth = "off" | "waiting" | "running" | "healthy" | "failing" | "overdue";

export type BackupSecretView = {
  previous: number;
  reencrypted: boolean;
  unreadable: number;
  backupsWithPrevious: number;
  neededUntil: string | null;
  removable: boolean;
};

export type BackupsView = {
  settings: Omit<BackupSettings, "secret_access_key">;
  secretKeySet: boolean;
  storageReady: boolean;
  health: BackupHealth;
  running: BackupState["running"];
  lastSuccess: BackupSuccess | null;
  lastFailure: BackupFailure | null;
  nextAt: string | null;
  pruneFailed: boolean;
  backups: (Omit<BackupObject, "kind"> & { previousSecret: boolean })[];
  signInsSavedAt: string | null;
  secret: BackupSecretView;
  canManage: boolean;
};

export type RestoreTarget = { mode: "replace" } | { mode: "into"; database: string };

export type RestoreOutcome = { database: string; kept: string; signedOut: number };

export type StorageFlags = { bucket: string; endpoint: string; region: string; prefix: string; addressing: string };
