import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveAutoReset } from "@/lib/providers/account-routing";
import { routingParamsSchema, autoResetBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: routingParamsSchema,
    body: autoResetBodySchema,
  },
  ({ params, body }) => saveAutoReset({ ...body, kind: params.kind } as Parameters<typeof saveAutoReset>[0]),
);
