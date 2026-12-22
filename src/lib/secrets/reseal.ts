import "server-only";

import { backupKeyId, backupKeys, resealText } from "@/lib/crypto";
import db from "@/lib/db/prisma";
import { asNumber, asRecord, asString, asStringArray } from "@/lib/gateway/core";
import { loginJournal } from "@/lib/gateway/upstreams/login-journal";
import { logger } from "@/lib/logging/logger";
import { keepRecoveryKeys } from "@/lib/secrets/retired-recovery-keys";
import { SEALED_COLUMNS } from "@/lib/secrets/sealed-columns";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { ResealCounts, SealedColumn, SecretChangeState } from "@/types/secrets";

const STATE_KEY = "app_secret_change";
const RECHECK_MS = 3_600_000;

function keyIds(): { current: string; previous: string[] } {
  const [current, ...previous] = backupKeys().map((key) => backupKeyId(key).toString("hex"));
  return { current, previous };
}

export async function secretChangeState(): Promise<SecretChangeState | null> {
  const row = await db.orm.public.Setting.where({ key: STATE_KEY }).select("value").first();
  const rec = asRecord(parseJsonOrNull(row?.value ?? ""));
  if (!rec) return null;
  return {
    current: asString(rec.current),
    previous: asStringArray(rec.previous),
    finishedAt: asString(rec.finishedAt),
    resealed: asNumber(rec.resealed, 0),
    unreadable: asNumber(rec.unreadable, 0),
  };
}

export async function resealColumn(column: SealedColumn): Promise<ResealCounts> {
  const counts = { resealed: 0, unreadable: 0 };
  for (const row of await column.rows()) {
    const next = resealText(row.value);
    counts.unreadable += next.unreadable;
    if (next.resealed && (await column.write(row.id, row.value, next.value))) counts.resealed += next.resealed;
  }
  return counts;
}

function recentlyChecked(state: SecretChangeState | null, ids: ReturnType<typeof keyIds>, now: Date): boolean {
  if (!state || state.current !== ids.current || state.previous.join() !== ids.previous.join()) return false;
  return now.getTime() - Date.parse(state.finishedAt) < RECHECK_MS;
}

export async function resealStoredSecrets(now = new Date()): Promise<number> {
  const ids = keyIds();
  if (!ids.previous.length) return 0;
  const before = await secretChangeState();
  if (recentlyChecked(before, ids, now)) return 0;
  await keepRecoveryKeys(now);
  const total = { resealed: 0, unreadable: 0 };
  const unreadable: string[] = [];
  for (const column of SEALED_COLUMNS) {
    const counts = await resealColumn(column);
    total.resealed += counts.resealed;
    total.unreadable += counts.unreadable;
    if (counts.unreadable) unreadable.push(column.name);
  }
  const journal = await loginJournal.reseal();
  total.resealed += journal.resealed;
  total.unreadable += journal.unreadable;
  if (journal.unreadable) unreadable.push("login journal");
  const sameChange = before?.current === ids.current && before.previous.join() === ids.previous.join();
  const state: SecretChangeState = {
    ...ids,
    finishedAt: now.toISOString(),
    resealed: total.resealed + (sameChange ? before.resealed : 0),
    unreadable: total.unreadable,
  };
  const value = JSON.stringify(state);
  await db.orm.public.Setting.upsert({ create: { key: STATE_KEY, value }, update: { value }, conflictOn: { key: STATE_KEY } });
  if (total.unreadable) logger.warn("app_secret.unreadable_values", { count: total.unreadable, places: unreadable });
  if (!sameChange || total.resealed) logger.info("app_secret.changed", { resealed: total.resealed, unreadable: total.unreadable });
  return total.resealed;
}
