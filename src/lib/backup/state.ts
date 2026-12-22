import "server-only";

import { BACKUP_ERROR_CODES, BACKUP_TRIGGERS } from "@/lib/backup/options";
import { parseBackupName } from "@/lib/backup/storage";
import db from "@/lib/db/prisma";
import { asBool, asNumber, asRecord, asString } from "@/lib/gateway/core";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { BackupObject, BackupState, BackupTrigger } from "@/types/backup";

const STATE_KEY = "backup_state";

const EMPTY_STATE: BackupState = {
  objects: [],
  running: null,
  lastSuccess: null,
  lastFailure: null,
  failures: 0,
  pruneFailed: false,
  watchedSince: "",
  alertedAt: "",
  signIns: null,
};

function trigger(value: unknown): BackupTrigger {
  return BACKUP_TRIGGERS.find((item) => item === value) ?? "schedule";
}

function objects(value: unknown): BackupObject[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const rec = asRecord(item);
    const parsed = parseBackupName(asString(rec?.name));
    return parsed ? [{ ...parsed, bytes: asNumber(rec?.bytes, 0) }] : [];
  });
}

export function parseBackupState(raw: unknown): BackupState {
  const rec = asRecord(raw);
  if (!rec) return { ...EMPTY_STATE };
  const running = asRecord(rec.running);
  const success = asRecord(rec.lastSuccess);
  const failure = asRecord(rec.lastFailure);
  const signIns = asRecord(rec.signIns);
  return {
    objects: objects(rec.objects),
    running: running ? { startedAt: asString(running.startedAt), trigger: trigger(running.trigger) } : null,
    lastSuccess: success
      ? {
          startedAt: asString(success.startedAt),
          finishedAt: asString(success.finishedAt),
          name: asString(success.name),
          bytes: asNumber(success.bytes, 0),
          includesContent: asBool(success.includesContent, false),
          trigger: trigger(success.trigger),
        }
      : null,
    lastFailure: failure ? { at: asString(failure.at), code: BACKUP_ERROR_CODES.find((code) => code === failure.code) ?? "FAILED" } : null,
    failures: asNumber(rec.failures, 0),
    pruneFailed: asBool(rec.pruneFailed, false),
    watchedSince: asString(rec.watchedSince),
    alertedAt: asString(rec.alertedAt),
    signIns: signIns ? { fingerprint: asString(signIns.fingerprint), savedAt: asString(signIns.savedAt) } : null,
  };
}

export async function readBackupState(): Promise<BackupState> {
  const row = await db.orm.public.Setting.where({ key: STATE_KEY }).select("value").first();
  return parseBackupState(parseJsonOrNull(row?.value ?? ""));
}

export async function writeBackupState(state: BackupState): Promise<void> {
  const value = JSON.stringify(state);
  await db.orm.public.Setting.upsert({ create: { key: STATE_KEY, value }, update: { value }, conflictOn: { key: STATE_KEY } });
}
