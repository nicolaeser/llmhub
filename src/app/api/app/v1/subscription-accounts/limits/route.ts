import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadSubscriptionLimits } from "@/lib/providers/connections";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true }, () =>
  loadSubscriptionLimits(),
);
