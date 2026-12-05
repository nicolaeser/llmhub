import { appRoute } from "@/lib/app-api/http";
import { loadNotificationPage } from "@/lib/notifications/feed";
import { notificationListQuerySchema } from "@/schemas/app/notifications";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null, query: notificationListQuerySchema }, ({ principal, query }) =>
  loadNotificationPage(principal, query),
);
