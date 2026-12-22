import { BACKUP_ERROR_CODES } from "@/lib/backup/options";
import { S3Error } from "@/lib/s3/client";
import { s3ProbeCode } from "@/lib/s3/probe";
import type { BackupErrorCode } from "@/types/backup";

const NETWORK_ERRORS = new Set(["AbortError", "TimeoutError"]);

export class BackupError extends Error {
  constructor(
    readonly code: BackupErrorCode,
    detail = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "BackupError";
  }
}

function knownCode(value: string): BackupErrorCode {
  return BACKUP_ERROR_CODES.find((code) => code === value) ?? "FAILED";
}

export function backupErrorCode(err: unknown): BackupErrorCode {
  if (err instanceof BackupError) return err.code;
  if (err instanceof S3Error) return knownCode(s3ProbeCode(err).code);
  if (err instanceof Error && (NETWORK_ERRORS.has(err.name) || (err instanceof TypeError && err.message === "fetch failed"))) {
    return "UNREACHABLE";
  }
  return "FAILED";
}
