import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteIdentityProvider, updateIdentityProvider } from "@/lib/settings/sign-in";
import { identityProviderParamsSchema, identityProviderReplaceSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  {
    permission: PERMISSIONS.SETTINGS_MANAGE,
    platformOnly: true,
    params: identityProviderParamsSchema,
    body: identityProviderReplaceSchema,
  },
  ({ params, body }) => updateIdentityProvider({ ...body, id: params.id }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, params: identityProviderParamsSchema },
  ({ params }) => deleteIdentityProvider({ id: params.id }),
);
