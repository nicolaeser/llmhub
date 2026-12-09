import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { isJevSource, legacyJevSettings } from "@/lib/gateway/catalog/jev-source";
import { DEFAULT_JEV_MODEL } from "@/lib/gateway/catalog/model-catalog";
import { jevAliasRoutable } from "@/lib/gateway/catalog/jev";
import { parseJsonOrNull } from "@/lib/utils/json";

export const JEV_SOURCE_ADOPTED = "catalog_jev_source_adopted";

const SETTING_ENTERPRISE = "enterprise";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function legacyJev(stored: unknown): Record<string, unknown> | null {
  if (!isRecord(stored) || !isRecord(stored.catalog_jev) || isJevSource(stored.catalog_jev.source)) return null;
  return stored.catalog_jev;
}

function legacyOf(jev: Record<string, unknown>) {
  return legacyJevSettings({
    enabled: jev.enabled === true,
    model: text(jev.model).trim() || DEFAULT_JEV_MODEL,
    api_key: text(jev.api_key),
    base_url: text(jev.base_url),
  });
}

export function adoptedJevSettings(jev: Record<string, unknown>, aliasRoutable: boolean): Record<string, unknown> {
  const legacy = legacyOf(jev);
  const parked = legacy.source === "provider" && !aliasRoutable;
  return {
    ...jev,
    enabled: parked ? false : legacy.enabled,
    source: parked ? "system_one" : legacy.source,
    model: legacy.model,
    alias: legacy.alias,
    base_url: legacy.base_url,
    internal: legacy.internal,
  };
}

async function markAdopted(q: Queryable): Promise<void> {
  await q.orm.public.Setting.createAndCount([{ key: JEV_SOURCE_ADOPTED, value: "1" }], { onConflict: "skip" });
}

export async function adoptJevSource(q: Queryable = db): Promise<{ source: string } | null> {
  if (await q.orm.public.Setting.where({ key: JEV_SOURCE_ADOPTED }).first()) return null;
  const row = await q.orm.public.Setting.where({ key: SETTING_ENTERPRISE }).first();
  const stored = row ? parseJsonOrNull(row.value) : null;
  const jev = legacyJev(stored);
  if (!row || !isRecord(stored) || !jev) {
    await markAdopted(q);
    return null;
  }
  const legacy = legacyOf(jev);
  const routable = legacy.source === "provider" && (await jevAliasRoutable(legacy.alias));
  const adopted = adoptedJevSettings(jev, routable);
  const count = await q.orm.public.Setting.where({ key: SETTING_ENTERPRISE, value: row.value }).updateAndCount({
    value: JSON.stringify({ ...stored, catalog_jev: adopted }),
  });
  if (!count) return null;
  await markAdopted(q);
  return { source: String(adopted.source) };
}
