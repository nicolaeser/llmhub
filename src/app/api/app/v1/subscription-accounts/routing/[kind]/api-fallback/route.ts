import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveApiFallback } from "@/lib/providers/account-routing";
import { routingParamsSchema, apiFallbackSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: routingParamsSchema,
    body: apiFallbackSchema,
  },
  ({ params, body }) => saveApiFallback({ kind: params.kind, enabled: body.enabled }),
);
