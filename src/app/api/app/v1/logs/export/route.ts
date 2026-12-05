import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { exportLogs } from "@/lib/gateway/request-logs/log-export";
import { logExportQuerySchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, query: logExportQuerySchema },
  ({ principal, query }) => exportLogs(principal, query),
);
