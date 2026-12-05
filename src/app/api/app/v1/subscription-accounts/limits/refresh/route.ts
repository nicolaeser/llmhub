import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadSubscriptionLimits } from "@/lib/providers/connections";
import { emptyBodySchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: emptyBodySchema },
  () => loadSubscriptionLimits({ refresh: true }),
);
