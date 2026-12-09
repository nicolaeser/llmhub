import { appRoute } from "@/lib/app-api/http";
import { dismissNotification } from "@/lib/notifications/feed";
import { notificationIdParamsSchema } from "@/schemas/app/notifications";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: null, params: notificationIdParamsSchema, status: 204 },
  ({ principal, params }) => dismissNotification(principal, params.id),
);
