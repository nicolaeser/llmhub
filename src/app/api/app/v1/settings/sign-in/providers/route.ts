import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createIdentityProvider } from "@/lib/settings/sign-in";
import { identityProviderBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: identityProviderBodySchema },
  ({ body }) => createIdentityProvider(body),
);
