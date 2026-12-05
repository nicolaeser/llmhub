import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadProviderHealth } from "@/lib/gateway/routing/health-report";
import { healthQuerySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true, query: healthQuerySchema },
  ({ query }) => loadProviderHealth(query.minutes),
);
