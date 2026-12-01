import "server-only";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { providerById, providerReady, resolveProvider } from "@/lib/auth/identity-providers";
import {
  appRolesOffered,
  buildAuthorizationUrl,
  exchangeOidcCode,
  fetchOidcDiscovery,
  oidcStateCookieOptions,
  signOidcState,
} from "@/lib/auth/oidc";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { asRecord, asString } from "@/lib/gateway/core";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { parseJsonOrNull } from "@/lib/utils/json";
import { identityProviderRefSchema } from "@/schemas/settings";
import type { AppRolesCheck, AppRolesCheckResult } from "@/types/auth";
import type { ProviderSettings } from "@/types/identity-providers";

const CHECK_KEY = "app_roles_check";
export const APP_ROLES_CHECK_TTL_MS = 15 * 60_000;
const RESULTS: readonly AppRolesCheckResult[] = ["admin", "no_admin", "other_account", "unavailable", "failed"];

export async function startAppRolesCheck(raw: unknown): Promise<{ url: string }> {
  await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE);
  const parsed = identityProviderRefSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const provider = await providerById(parsed.data.id);
  if (!provider) throw new Error("NOT_FOUND");
  if (!providerReady(provider)) throw new Error("SSO_NOT_READY");
  const resolved = resolveProvider(provider);
  const disc = await fetchOidcDiscovery(resolved.issuer);
  if (!appRolesOffered(disc)) throw new Error("APP_ROLES_UNAVAILABLE");
  const state = signOidcState({ purpose: "role_check", providerId: provider.id });
  const opts = oidcStateCookieOptions();
  (await cookies()).set(opts.name, state.cookie, opts);
  return { url: buildAuthorizationUrl(disc, resolved, state) };
}

async function checkIdentity(
  provider: ProviderSettings,
  userId: string,
  input: { code: string; nonce: string; verifier: string },
): Promise<Omit<AppRolesCheck, "at">> {
  const identity = await exchangeOidcCode({ resolved: resolveProvider(provider), ...input });
  if (identity.appRoles === null) return { result: "unavailable", email: identity.email };
  const linked = await db.orm.public.UserIdentity.where({ userId, issuer: identity.issuer }).select("subject").first();
  if (linked && linked.subject !== identity.subject) return { result: "other_account", email: identity.email };
  return { result: identity.appRoles.includes("admin") ? "admin" : "no_admin", email: identity.email };
}

type CheckInput = { code: string; nonce: string; verifier: string; idpError: string; providerId: string };

async function checkOutcome(
  provider: ProviderSettings | null,
  userId: string,
  input: CheckInput,
): Promise<Omit<AppRolesCheck, "at">> {
  if (input.idpError) return { result: input.idpError === "access_denied" ? "no_admin" : "failed", email: "" };
  if (!input.code || !provider || !providerReady(provider)) return { result: "failed", email: "" };
  try {
    return await checkIdentity(provider, userId, input);
  } catch (err) {
    logger.warn("settings.app_roles_check_failed", errorFields(err));
    return { result: "failed", email: "" };
  }
}

export async function completeAppRolesCheck(input: CheckInput): Promise<AppRolesCheckResult | null> {
  const session = await requirePlatformPermission(PERMISSIONS.SETTINGS_MANAGE).catch(() => null);
  if (!session) return null;
  const provider = await providerById(input.providerId);
  const outcome = await checkOutcome(provider, session.user.id, input);
  const check = {
    userId: session.user.id,
    providerId: provider?.id ?? "",
    issuer: provider?.issuer ?? "",
    ...outcome,
    at: Date.now(),
  };
  await db.orm.public.Setting.upsert({
    create: { key: CHECK_KEY, value: JSON.stringify(check) },
    update: { value: JSON.stringify(check) },
    conflictOn: { key: CHECK_KEY },
  });
  await writeAudit({
    actor: session.user.id,
    action: "settings.app_roles_check",
    objectType: "identity_provider",
    objectId: check.providerId || "unknown",
    after: { result: check.result },
  });
  return check.result;
}

export async function readAppRolesCheck(
  userId: string,
  provider: Pick<ProviderSettings, "id" | "issuer">,
  now = Date.now(),
): Promise<AppRolesCheck | null> {
  const row = await db.orm.public.Setting.where({ key: CHECK_KEY }).first();
  const rec = asRecord(parseJsonOrNull(row?.value ?? ""));
  if (!rec || rec.userId !== userId || rec.providerId !== provider.id || rec.issuer !== provider.issuer) return null;
  const at = typeof rec.at === "number" ? rec.at : 0;
  const result = RESULTS.find((value) => value === rec.result);
  if (!result || now - at > APP_ROLES_CHECK_TTL_MS) return null;
  return { result, email: asString(rec.email), at };
}
