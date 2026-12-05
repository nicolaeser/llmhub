import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadCacheStats } from "@/lib/settings/caching";
import { cacheStatsQuerySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  {
    permission: [PERMISSIONS.SETTINGS_READ, PERMISSIONS.SPEND_READ_ALL],
    platformOnly: true,
    query: cacheStatsQuerySchema,
  },
  ({ query }) => loadCacheStats(query),
);
