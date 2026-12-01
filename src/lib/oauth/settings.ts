import "server-only";
import db from "@/lib/db/prisma";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { OAuthServerSettings } from "@/types/oauth";

export const OAUTH_SETTINGS_KEY = "oauth_server";
export const DEFAULT_OAUTH_SETTINGS: OAuthServerSettings = { enabled: true, registration: true };

export function normalizeOAuthSettings(raw: unknown): OAuthServerSettings {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : DEFAULT_OAUTH_SETTINGS.enabled,
    registration: typeof rec.registration === "boolean" ? rec.registration : DEFAULT_OAUTH_SETTINGS.registration,
  };
}

export async function oauthSettings(): Promise<OAuthServerSettings> {
  const row = await db.orm.public.Setting.where({ key: OAUTH_SETTINGS_KEY }).select("value").first();
  return normalizeOAuthSettings(row ? parseJsonOrNull(row.value) : null);
}

export async function storeOAuthSettings(settings: OAuthServerSettings): Promise<OAuthServerSettings> {
  const value = JSON.stringify(settings);
  await db.orm.public.Setting.upsert({ create: { key: OAUTH_SETTINGS_KEY, value }, update: { value } });
  return settings;
}

export async function companyAllowsApps(orgId: string | null): Promise<boolean> {
  if (!orgId) return true;
  const org = await db.orm.public.Organization.where({ id: orgId }).select("oauthApps").first();
  return org?.oauthApps ?? false;
}
