import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { countNewLogs } from "@/lib/gateway/request-logs/explorer";
import { newLogsQuerySchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, query: newLogsQuerySchema },
  ({ query: { since, ...filters } }) => countNewLogs({ since, filters }),
);
