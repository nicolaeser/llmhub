import { appRoute } from "@/lib/app-api/http";
import { markNotificationsRead } from "@/lib/notifications/feed";
import { notificationReadSchema } from "@/schemas/app/notifications";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: null, body: notificationReadSchema }, ({ principal, body }) =>
  markNotificationsRead(principal, body),
);
