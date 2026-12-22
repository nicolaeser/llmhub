export const BACKUP_INTERVALS_HOURS = [1, 6, 12, 24] as const;

export const BACKUP_RETENTION_DEFAULT_DAYS = 30;

export const BACKUP_RETENTION_MAX_DAYS = 3_650;

export const DEFAULT_BACKUP_PREFIX = "llmhub-backups";

export const BACKUP_KINDS = ["database", "sign-ins"] as const;

export const BACKUP_TRIGGERS = ["schedule", "manual", "cli"] as const;

export const BACKUP_ERROR_CODES = [
  "TOOL_MISSING",
  "VERSION_MISMATCH",
  "DUMP_FAILED",
  "RESTORE_FAILED",
  "NOT_A_BACKUP",
  "UNSUPPORTED_VERSION",
  "WRONG_KEY",
  "TAMPERED",
  "TRUNCATED",
  "INCOMPLETE_UPLOAD",
  "INTERRUPTED",
  "UNREACHABLE",
  "AUTH",
  "SIGNATURE",
  "DENIED",
  "NO_BUCKET",
  "REGION",
  "FAILED",
] as const;

export const SIGN_IN_BACKUPS_KEPT = 3;

export const CONTENT_TABLES = ["RequestLogContent", "RequestLogAttachment", "LogAttachment"] as const;

export const BACKUP_LEASE = "backup_lock";
