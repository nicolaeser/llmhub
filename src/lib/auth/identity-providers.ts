import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { arrays } from "@/lib/db/sql";
import type { Row } from "@/lib/db/types";
import { oidcIsReady, resolveOidc } from "@/lib/auth/oidc";
import { DEFAULT_OIDC_SCOPES, OIDC_PROVIDER_IDS, oidcScopes, trimIssuer } from "@/lib/auth/oidc-presets";
import { open } from "@/lib/crypto";
import { env } from "@/lib/env";
import { asRecord, asString } from "@/lib/gateway/core";
import type { OidcProviderId, ResolvedOidc, RoleMapping } from "@/types/auth";
import type { ProviderSecretSource, ProviderSettings, SsoProviderOption } from "@/types/identity-providers";

export const IDENTITY_PROVIDERS_ADOPTED = "identity_providers_adopted";

type ProviderRow = Row<"IdentityProvider">;

function presetOf(value: string): OidcProviderId {
  return OIDC_PROVIDER_IDS.find((id) => id === value) ?? "generic";
}

export function storedDomains(raw: readonly (string | null)[] | null): string[] {
  return (raw ?? []).flatMap((domain) => (domain ? [domain] : []));
}

export function storedRoleMappings(raw: unknown): RoleMapping[] {
  return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    const rec = asRecord(entry);
    const group = asString(rec?.group).trim();
    const roleId = asString(rec?.role_id).trim();
    return group && roleId ? [{ group, role_id: roleId }] : [];
  });
}

function secretOf(row: Pick<ProviderRow, "clientSecret" | "orgId">): { clientSecret: string; secretSource: ProviderSecretSource } {
  const stored = row.clientSecret ? open(row.clientSecret).trim() : "";
  if (stored) return { clientSecret: stored, secretSource: "stored" };
  const environment = row.orgId === null ? (env.OIDC_CLIENT_SECRET ?? "").trim() : "";
  return environment ? { clientSecret: environment, secretSource: "environment" } : { clientSecret: "", secretSource: "missing" };
}

export function providerSettings(row: ProviderRow): ProviderSettings {
  return {
    id: row.id,
    slug: row.slug,
    orgId: row.orgId,
    showOnLogin: row.showOnLogin,
    ...secretOf(row),
    enabled: row.enabled,
    provider: presetOf(row.preset),
    issuer: trimIssuer(row.issuer),
    client_id: row.clientId.trim(),
    scopes: oidcScopes(row.scopes || DEFAULT_OIDC_SCOPES),
    groups_claim: row.groupsClaim.trim(),
    role_mappings: storedRoleMappings(row.roleMappings),
    default_role_id: row.defaultRoleId ?? "",
    default_org_id: row.orgId ?? row.defaultOrgId ?? "",
    allowed_domains: storedDomains(row.domains),
    sso_only: row.ssoOnly,
    display_name: row.name,
    app_roles: row.appRoles,
  };
}

export function providerReady(provider: ProviderSettings): boolean {
  return oidcIsReady(provider, { clientSecret: provider.clientSecret });
}

export function resolveProvider(provider: ProviderSettings): ResolvedOidc {
  return resolveOidc(provider, { clientSecret: provider.clientSecret });
}

export function providerIssuers(provider: Pick<ProviderSettings, "issuer">): string[] {
  return [provider.issuer, `${provider.issuer}/`];
}

export async function listProviders(q: Queryable = db): Promise<ProviderSettings[]> {
  const rows = await q.orm.public.IdentityProvider.orderBy([(row) => row.name.asc(), (row) => row.slug.asc()]).all();
  return rows.map(providerSettings);
}

export async function readyProviders(q: Queryable = db): Promise<ProviderSettings[]> {
  return (await listProviders(q)).filter(providerReady);
}

export async function providerById(id: string, q: Queryable = db): Promise<ProviderSettings | null> {
  if (!id) return null;
  const row = await q.orm.public.IdentityProvider.where({ id }).first();
  return row ? providerSettings(row) : null;
}

export async function readyProviderBySlug(slug: string): Promise<ProviderSettings | null> {
  if (!slug) return null;
  const row = await db.orm.public.IdentityProvider.where({ slug: slug.toLowerCase() }).first();
  const provider = row ? providerSettings(row) : null;
  return provider && providerReady(provider) ? provider : null;
}

export async function soleReadyProvider(): Promise<ProviderSettings | null> {
  const ready = await readyProviders();
  return ready.length === 1 ? ready[0]! : null;
}

export async function readyProviderForEmail(email: string): Promise<ProviderSettings | null> {
  const domain = email.trim().toLowerCase().split("@").at(-1) ?? "";
  if (!domain || !email.includes("@")) return null;
  const rows = await db.orm.public.IdentityProvider.where({ enabled: true })
    .where((row, { fns }) => arrays.has(fns, row.domains, domain))
    .all();
  return rows.map(providerSettings).find(providerReady) ?? null;
}

export async function loginProviders(): Promise<SsoProviderOption[]> {
  return (await readyProviders())
    .filter((provider) => provider.showOnLogin)
    .map((provider) => ({ slug: provider.slug, name: provider.display_name }));
}

export async function platformSsoOnly(): Promise<boolean> {
  return (await readyProviders()).some((provider) => provider.orgId === null && provider.sso_only);
}

export async function adoptedProviderId(q: Queryable = db): Promise<string | null> {
  const marker = await q.orm.public.Setting.where({ key: IDENTITY_PROVIDERS_ADOPTED }).first();
  return marker ? marker.value : null;
}

export async function providersAdopted(q: Queryable = db): Promise<boolean> {
  return (await adoptedProviderId(q)) !== null;
}

type StoredLink = { providerId: string | null; issuer: string };

export function linkedProvider(
  link: StoredLink,
  providers: readonly ProviderSettings[],
  adoptedId: string | null,
): ProviderSettings | null {
  if (link.providerId) return providers.find((provider) => provider.id === link.providerId) ?? null;
  const legacy = adoptedId ? providers.find((provider) => provider.id === adoptedId) : undefined;
  if (legacy) return legacy;
  const issuer = trimIssuer(link.issuer);
  const matching = providers.filter((provider) => provider.orgId === null && provider.issuer === issuer);
  return matching.length === 1 ? matching[0]! : null;
}

export async function storedLinkResolver(providers: readonly ProviderSettings[]) {
  const adoptedId = await adoptedProviderId();
  return (link: StoredLink) => linkedProvider(link, providers, adoptedId);
}

export async function providerForStoredLink(
  link: StoredLink,
  providers: readonly ProviderSettings[],
): Promise<ProviderSettings | null> {
  return (await storedLinkResolver(providers))(link);
}

export async function providerOfScimToken(hash: string): Promise<ProviderSettings | null> {
  const row = await db.orm.public.IdentityProvider.where({ scimTokenHash: hash }).first();
  return row ? providerSettings(row) : null;
}
