import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { downloadAttachment } from "@/lib/gateway/request-logs/log-export";
import { attachmentParamsSchema } from "@/schemas/app/logs";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: [PERMISSIONS.SPEND_READ, PERMISSIONS.LOGS_CONTENT], params: attachmentParamsSchema },
  ({ principal, params }) => downloadAttachment(principal, params.sha256),
);
