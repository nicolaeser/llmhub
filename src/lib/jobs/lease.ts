import "server-only";

import db from "@/lib/db/prisma";

async function insertLeaseIfAbsent(key: string, value: string): Promise<boolean> {
  const count = await db.orm.public.Setting.createAndCount([{ key, value }], { onConflict: "skip" });
  return count > 0;
}

export async function acquireLease(key: string, ttlMs: number, now = Date.now()): Promise<string | null> {
  const value = String(now + ttlMs);
  if (await insertLeaseIfAbsent(key, value)) return value;
  const expired = await db.orm.public.Setting.where({ key })
    .where((setting) => setting.value.lt(String(now)))
    .deleteAndCount();
  return expired > 0 && (await insertLeaseIfAbsent(key, value)) ? value : null;
}

export async function claimLease(key: string, ttlMs: number, now = Date.now()): Promise<boolean> {
  return (await acquireLease(key, ttlMs, now)) !== null;
}

export async function releaseLease(key: string, token: string): Promise<void> {
  await db.orm.public.Setting.where({ key, value: token }).deleteAndCount();
}

export async function renewLease(key: string, token: string, ttlMs: number, now = Date.now()): Promise<string | null> {
  const value = String(now + ttlMs);
  if (value === token) return token;
  const renewed = await db.orm.public.Setting.where({ key, value: token }).updateAndCount({ value });
  return renewed > 0 ? value : null;
}
