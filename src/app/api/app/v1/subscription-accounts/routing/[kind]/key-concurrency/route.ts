import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveKeyConcurrency } from "@/lib/providers/account-routing";
import { routingParamsSchema, keyConcurrencySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: routingParamsSchema,
    body: keyConcurrencySchema,
  },
  ({ params, body }) => saveKeyConcurrency({ kind: params.kind, limit: body.limit }),
);
