import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { explicitDisplay } from "@/lib/export/display";
import { exportRequestLog } from "@/lib/export/request-log-export";
import { logDetailExportQuerySchema } from "@/schemas/app/logs";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, params: idParamsSchema, query: logDetailExportQuerySchema },
  ({ principal, params, query }) =>
    exportRequestLog(principal, params.id, query.format, () =>
      explicitDisplay(query.locale ?? "en", query.timeZone ?? "UTC"),
    ),
);
