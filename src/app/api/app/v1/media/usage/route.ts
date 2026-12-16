import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { mediaUsageReport } from "@/lib/gateway/media/media-usage-report";
import { mediaUsageQuerySchema } from "@/schemas/app/media";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ, query: mediaUsageQuerySchema }, ({ query }) =>
  mediaUsageReport(query.days),
);
