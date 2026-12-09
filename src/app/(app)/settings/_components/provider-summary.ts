import type { IdentityProviderView } from "@/types/identity-providers";

export type ProviderStatus = "active" | "disabled" | "incomplete";

export function providerStatus(provider: Pick<IdentityProviderView, "enabled" | "ready">): ProviderStatus {
  if (!provider.enabled) return "disabled";
  return provider.ready ? "active" : "incomplete";
}

export const PLATFORM_COMPANY = "__none";

export function companyName(provider: Pick<IdentityProviderView, "orgId">, companies: readonly { id: string; alias: string }[]) {
  return companies.find((org) => org.id === provider.orgId)?.alias ?? "";
}

export function providerSummary(provider: IdentityProviderView, companies: readonly { id: string; alias: string }[]) {
  return {
    company: companyName(provider, companies) || PLATFORM_COMPANY,
    domains: provider.domains.length,
    firstDomain: provider.domains[0] ?? "",
    ssoOnly: provider.ssoOnly ? "true" : "false",
    appRoles: provider.appRoles ? "true" : "false",
    scim: provider.scimTokenSet ? "true" : "false",
    people: provider.identities,
  };
}
