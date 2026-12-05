import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveRefreshCap } from "@/lib/providers/account-routing";
import { routingParamsSchema, refreshCapSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: routingParamsSchema, body: refreshCapSchema },
  ({ params, body }) => saveRefreshCap({ kind: params.kind, cap: body.cap }),
);
