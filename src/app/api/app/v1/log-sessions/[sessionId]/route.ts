import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogSession } from "@/lib/gateway/request-logs/sessions";
import { logSessionParamsSchema, logSessionQuerySchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, params: logSessionParamsSchema, query: logSessionQuerySchema },
  ({ params, query: { page, keyId, userId } }) => loadLogSession({ ref: { ...params, keyId, userId }, page }),
);
