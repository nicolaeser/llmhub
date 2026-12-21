import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadConnectStats } from "@/lib/connect/stats";
import { connectStatsQuerySchema } from "@/schemas/app/connect";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true, query: connectStatsQuerySchema }, ({ query }) =>
  loadConnectStats(query),
);
