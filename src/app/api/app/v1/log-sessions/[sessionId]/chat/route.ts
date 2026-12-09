import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogSessionChat } from "@/lib/gateway/request-logs/sessions";
import { logSessionChatQuerySchema, logSessionParamsSchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, params: logSessionParamsSchema, query: logSessionChatQuerySchema },
  ({ params, query }) => loadLogSessionChat({ ref: { ...params, ...query } }),
);
