import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadProviderLimits } from "@/lib/providers/connections";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true, params: idParamsSchema },
  ({ params }) => loadProviderLimits({ id: params.id }),
);
