import "server-only";
import type { Tx } from "@/lib/db/prisma";
import { withSerializableRetry } from "@/lib/db/serializable";
import { IDENTITY_PROVIDERS_ADOPTED } from "@/lib/auth/identity-providers";
import { issuerHost, MAX_ALLOWED_DOMAINS, providerName, providerSlug } from "@/lib/auth/oidc-presets";
import { normalizeOidc } from "@/lib/settings/enterprise";
import { asRecord } from "@/lib/gateway/core";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { OidcSettings } from "@/types/auth";

const SETTING_ENTERPRISE = "enterprise";
const SCIM_TOKEN_KEY = "scim_token_hash";

export type AdoptionOutcome = "adopted" | "already_adopted" | "providers_exist" | "not_configured";

export function adoptableOidc(stored: string | null | undefined): OidcSettings | null {
  const oidc = normalizeOidc(asRecord(parseJsonOrNull(stored ?? ""))?.oidc);
  return oidc.issuer && oidc.client_id.trim() ? oidc : null;
}

async function existingId(tx: Tx, model: "Role" | "Organization", id: string): Promise<string | null> {
  if (!id) return null;
  const row =
    model === "Role"
      ? await tx.orm.public.Role.where({ id }).select("id").first()
      : await tx.orm.public.Organization.where({ id }).select("id").first();
  return row?.id ?? null;
}

async function adopt(tx: Tx): Promise<AdoptionOutcome> {
  if (await tx.orm.public.Setting.where({ key: IDENTITY_PROVIDERS_ADOPTED }).select("key").first()) return "already_adopted";
  if (await tx.orm.public.IdentityProvider.select("id").first()) return "providers_exist";
  const enterprise = await tx.orm.public.Setting.where({ key: SETTING_ENTERPRISE }).first();
  const oidc = adoptableOidc(enterprise?.value);
  if (!oidc) return "not_configured";
  const scimToken = await tx.orm.public.Setting.where({ key: SCIM_TOKEN_KEY }).first();
  const name = providerName(oidc) || "SSO";
  const provider = await tx.orm.public.IdentityProvider.create({
    slug: providerSlug(oidc.display_name) || providerSlug(issuerHost(oidc.issuer)) || "sso",
    name: name.slice(0, 60),
    preset: oidc.provider,
    issuer: oidc.issuer,
    clientId: oidc.client_id.trim(),
    clientSecret: null,
    scopes: oidc.scopes,
    groupsClaim: oidc.groups_claim,
    appRoles: oidc.app_roles,
    roleMappings: oidc.role_mappings,
    defaultRoleId: await existingId(tx, "Role", oidc.default_role_id),
    defaultOrgId: await existingId(tx, "Organization", oidc.default_org_id),
    domains: [...new Set(oidc.allowed_domains)].slice(0, MAX_ALLOWED_DOMAINS),
    showOnLogin: true,
    enabled: oidc.enabled,
    ssoOnly: oidc.sso_only,
    orgId: null,
    scimTokenHash: scimToken?.value || null,
    scimTokenAt: scimToken ? new Date() : null,
  });
  await tx.orm.public.UserIdentity.where((identity) => identity.providerId.isNull())
    .where((identity) => identity.issuer.in([oidc.issuer, `${oidc.issuer}/`]))
    .updateAndCount({ providerId: provider.id });
  await tx.orm.public.SsoSession.where((session) => session.providerId.isNull()).updateAndCount({ providerId: provider.id });
  await tx.orm.public.ScimGroup.where((group) => group.providerId.isNull()).updateAndCount({ providerId: provider.id });
  await tx.orm.public.Setting.create({ key: IDENTITY_PROVIDERS_ADOPTED, value: provider.id });
  return "adopted";
}

export async function adoptIdentityProviders(): Promise<AdoptionOutcome> {
  return withSerializableRetry(adopt, 5);
}
