import "server-only";
import { fetchOidcDiscovery, requestAccessUrl } from "@/lib/auth/oidc";
import { providerName } from "@/lib/auth/oidc-presets";
import { readyProviderBySlug, resolveProvider, soleReadyProvider } from "@/lib/auth/identity-providers";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { SsoAccessHelp } from "@/types/auth";

export async function ssoAccessHelp(slug = ""): Promise<SsoAccessHelp> {
  const provider = slug ? await readyProviderBySlug(slug) : await soleReadyProvider();
  if (!provider) return { provider: "", requestAccessUrl: "" };
  const resolved = resolveProvider(provider);
  try {
    return { provider: providerName(provider), requestAccessUrl: requestAccessUrl(await fetchOidcDiscovery(resolved.issuer), resolved) };
  } catch (err) {
    logger.warn("sso.access_help_failed", errorFields(err));
    return { provider: providerName(provider), requestAccessUrl: "" };
  }
}
