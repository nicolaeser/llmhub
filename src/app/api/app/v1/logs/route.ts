import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogs } from "@/lib/gateway/request-logs/explorer";
import { logListQuerySchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, query: logListQuerySchema },
  ({ query: { page, pageSize, ...filters } }) => loadLogs({ page, pageSize, filters }),
);
