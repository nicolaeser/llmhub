import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogKeyUsage } from "@/lib/gateway/request-logs/explorer";
import { keyUsageQuerySchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ, query: keyUsageQuerySchema }, ({ query }) =>
  loadLogKeyUsage(query),
);
