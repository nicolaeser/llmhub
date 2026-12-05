import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogDetail } from "@/lib/gateway/request-logs/explorer";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ, params: idParamsSchema }, ({ params }) =>
  loadLogDetail(params.id),
);
