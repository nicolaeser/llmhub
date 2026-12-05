import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setIdentityProviderEnabled } from "@/lib/settings/sign-in";
import { identityProviderEnabledSchema, identityProviderParamsSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.SETTINGS_MANAGE,
    platformOnly: true,
    params: identityProviderParamsSchema,
    body: identityProviderEnabledSchema,
  },
  ({ params, body }) => setIdentityProviderEnabled({ ...body, id: params.id }),
);
