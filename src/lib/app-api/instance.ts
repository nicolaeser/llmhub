import "server-only";
import { env } from "@/lib/env";
import { listProviders, providerReady } from "@/lib/auth/identity-providers";
import { localSignInPolicyOf, localSignInRestricted } from "@/lib/auth/local-sign-in";
import { providerName } from "@/lib/auth/oidc-presets";
import { passkeysAvailable } from "@/lib/auth/passkeys";
import { passwordResetEnabled } from "@/lib/auth/self-service";
import { getEnterprise, normalizeMobileApp } from "@/lib/settings/enterprise";
import { currentBuild } from "@/lib/updates/build";
import type { InstanceMetadata } from "@/types/app-api";

export const APP_API_REVISION = 16;

export async function instanceMetadata(): Promise<InstanceMetadata> {
  const [enterprise, providers] = await Promise.all([getEnterprise(), listProviders()]);
  const ready = providers.filter(providerReady);
  const ssoOnly = ready.some((provider) => provider.orgId === null && provider.sso_only);
  const shown = ready.filter((provider) => provider.showOnLogin);
  const mobileApp = normalizeMobileApp(enterprise.mobile_app);
  const appUrl = env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "");
  return {
    product: "llmhub",
    name: URL.canParse(appUrl) ? new URL(appUrl).host : appUrl,
    appUrl,
    build: currentBuild(),
    version: env.BUILD_ID ?? null,
    api: { versions: ["v1"], revision: APP_API_REVISION },
    appAccess: mobileApp.enabled,
    signIn: {
      password: true,
      passkeys: passkeysAvailable(),
      registration: enterprise.registration_enabled === true && !ssoOnly,
      passwordReset: passwordResetEnabled(),
      sso: {
        enabled: ready.length > 0,
        displayName: ready[0] ? providerName(ready[0]) : "",
        ssoOnly,
        localRestricted: localSignInRestricted(localSignInPolicyOf(providers)),
        providers: shown.map((provider) => ({ slug: provider.slug, name: providerName(provider) })),
        discovery: ready.some((provider) => provider.allowed_domains.length > 0),
      },
    },
    capabilities: {
      push: mobileApp.push,
      live: true,
      connect: true,
      connectPurge: true,
      connectStats: true,
      search: true,
      notificationSettings: true,
      digest: true,
      policy: true,
      mcpInstances: true,
      mcpBuilds: true,
      mcpBuildBudgets: true,
      mcpInstanceToolRefresh: true,
      mcpHostedVerify: true,
      jevSource: true,
      chat: true,
      chatModelRoutes: true,
      totpEnrollment: true,
      cooldownReset: true,
      kickoffDiagnostics: true,
      embedWidgets: true,
      media: true,
    },
  };
}
