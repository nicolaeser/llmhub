import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadSubscriptionKeyUsage } from "@/lib/providers/key-usage";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true }, () =>
  loadSubscriptionKeyUsage(),
);
