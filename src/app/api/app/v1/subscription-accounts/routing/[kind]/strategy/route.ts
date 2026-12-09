import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveAccountRouting } from "@/lib/providers/account-routing";
import { routingParamsSchema, routingStrategySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: routingParamsSchema,
    body: routingStrategySchema,
  },
  ({ params, body }) => saveAccountRouting({ kind: params.kind, strategy: body.strategy }),
);
