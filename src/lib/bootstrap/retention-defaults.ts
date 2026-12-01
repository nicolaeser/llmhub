import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import {
  DEFAULT_OBJECT_RETENTION_DAYS,
  DEFAULT_SECURITY_RETENTION_DAYS,
} from "@/lib/settings/retention-defaults";

export const RETENTION_DEFAULTS_ADOPTED = "retention_defaults_7d_5gb";

const SETTING_ENTERPRISE = "enterprise";

const REPLACED_DEFAULTS: Record<string, number> = {
  log_retention_days: 30,
  content_retention_days: 30,
  content_max_gb: 0,
};

const UNCHANGED_DEFAULTS: Record<string, number> = {
  spend_retention_days: 0,
  usage_retention_days: 0,
  audit_retention_days: 0,
  security_retention_days: DEFAULT_SECURITY_RETENTION_DAYS,
  object_retention_days: DEFAULT_OBJECT_RETENTION_DAYS,
  file_retention_days: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storedNumber(record: Record<string, unknown>, field: string, fallback: number): number {
  const value = record[field];
  if (value === undefined || value === null) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function withAdoptedRetentionDefaults(stored: unknown): Record<string, unknown> | null {
  if (!isRecord(stored)) return null;
  const tuned = Object.entries(UNCHANGED_DEFAULTS).some(
    ([field, fallback]) => storedNumber(stored, field, fallback) !== fallback,
  );
  if (tuned) return null;
  const stale = Object.entries(REPLACED_DEFAULTS)
    .filter(([field, previous]) => field in stored && storedNumber(stored, field, previous) === previous)
    .map(([field]) => field);
  if (!stale.length) return null;
  return Object.fromEntries(Object.entries(stored).filter(([field]) => !stale.includes(field)));
}

function parsed(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

async function markAdopted(q: Queryable): Promise<void> {
  await q.orm.public.Setting.createAndCount([{ key: RETENTION_DEFAULTS_ADOPTED, value: "1" }], { onConflict: "skip" });
}

export async function adoptRetentionDefaults(q: Queryable = db): Promise<void> {
  if (await q.orm.public.Setting.where({ key: RETENTION_DEFAULTS_ADOPTED }).first()) return;
  const loggingSaved = await q.orm.public.GatewayAuditLog.where({ action: "settings.logging" }).select("id").first();
  const row = await q.orm.public.Setting.where({ key: SETTING_ENTERPRISE }).first();
  const next = loggingSaved || !row ? null : withAdoptedRetentionDefaults(parsed(row.value));
  if (row && next) {
    const count = await q.orm.public.Setting.where({ key: SETTING_ENTERPRISE, value: row.value }).updateAndCount({
      value: JSON.stringify(next),
    });
    if (!count) return;
  }
  await markAdopted(q);
}
