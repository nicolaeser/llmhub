import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadProviderLimits } from "@/lib/providers/connections";
import { emptyBodySchema } from "@/schemas/app/auth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema, body: emptyBodySchema },
  ({ params }) => loadProviderLimits({ id: params.id, refresh: true }),
);
