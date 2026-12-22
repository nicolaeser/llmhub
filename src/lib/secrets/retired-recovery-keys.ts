import "server-only";

import { open, previousSubkeys, seal } from "@/lib/crypto";
import db from "@/lib/db/prisma";
import { asRecord, asString } from "@/lib/gateway/core";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { RetiredRecoveryKey } from "@/types/secrets";

const SETTING_KEY = "retired_recovery_keys";

function storedKeys(value: string | undefined): RetiredRecoveryKey[] {
  const parsed = parseJsonOrNull(value ?? "");
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    const rec = asRecord(item);
    const key = open(asString(rec?.key));
    const retiredAt = asString(rec?.retiredAt);
    return key && retiredAt ? [{ key, retiredAt }] : [];
  });
}

async function readRetired(): Promise<RetiredRecoveryKey[]> {
  const row = await db.orm.public.Setting.where({ key: SETTING_KEY }).select("value").first();
  return storedKeys(row?.value);
}

export async function earlierRecoveryKeys(): Promise<Buffer[]> {
  const retired = (await readRetired()).map((entry) => entry.key);
  const previous = previousSubkeys("data").map((key) => key.toString("base64"));
  return [...new Set([...previous, ...retired])].map((key) => Buffer.from(key, "base64"));
}

async function openCodesBefore(retiredAt: string): Promise<boolean> {
  const row = await db.orm.public.RecoveryCode.where({ usedAt: null })
    .where((code) => code.createdAt.lte(new Date(retiredAt)))
    .select("id")
    .first();
  return row !== null;
}

export async function keepRecoveryKeys(now: Date): Promise<void> {
  const known = await readRetired();
  const added = previousSubkeys("data")
    .map((key) => key.toString("base64"))
    .filter((key) => !known.some((entry) => entry.key === key))
    .map((key) => ({ key, retiredAt: now.toISOString() }));
  const kept: RetiredRecoveryKey[] = [];
  for (const entry of [...known, ...added]) if (await openCodesBefore(entry.retiredAt)) kept.push(entry);
  if (kept.length === known.length && !added.some((entry) => kept.includes(entry))) return;
  const value = JSON.stringify(kept.map((entry) => ({ ...entry, key: seal(entry.key) })));
  await db.orm.public.Setting.upsert({ create: { key: SETTING_KEY, value }, update: { value }, conflictOn: { key: SETTING_KEY } });
}
