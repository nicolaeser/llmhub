import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { revokeScimToken } from "@/lib/settings/sign-in";
import { identityProviderParamsSchema, identityProviderScimSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: PERMISSIONS.SETTINGS_MANAGE,
    platformOnly: true,
    params: identityProviderParamsSchema,
    body: identityProviderScimSchema,
    stepUp: true,
  },
  ({ params, body }) => revokeScimToken({ ...body, id: params.id }),
);
