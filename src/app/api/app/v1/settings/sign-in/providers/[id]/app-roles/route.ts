import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setAppRolesMode } from "@/lib/settings/sign-in";
import { identityProviderAppRolesSchema, identityProviderParamsSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.SETTINGS_MANAGE,
    platformOnly: true,
    params: identityProviderParamsSchema,
    body: identityProviderAppRolesSchema,
  },
  ({ params, body }) => setAppRolesMode({ ...body, id: params.id }),
);
