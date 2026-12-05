import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadReplay } from "@/lib/gateway/request-logs/replay";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  {
    permission: [PERMISSIONS.PLAYGROUND_USE, PERMISSIONS.SPEND_READ, PERMISSIONS.LOGS_CONTENT],
    params: idParamsSchema,
  },
  ({ params }) => loadReplay(params.id),
);
