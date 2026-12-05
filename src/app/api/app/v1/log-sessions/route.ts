import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogSessions } from "@/lib/gateway/request-logs/sessions";
import { logSessionListQuerySchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, query: logSessionListQuerySchema },
  ({ query: { page, pageSize, sort, direction, ...filters } }) =>
    loadLogSessions({ page, pageSize, filters, sort: { by: sort, direction } }),
);
