import { appRoute } from "@/lib/app-api/http";
import { loadNotificationPreferences, saveNotificationPreferences } from "@/lib/notifications/preferences";
import { notificationPreferencesSchema } from "@/schemas/app/notifications";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, ({ principal }) => loadNotificationPreferences(principal));

export const PUT = appRoute({ permission: null, body: notificationPreferencesSchema }, ({ principal, body }) =>
  saveNotificationPreferences(principal, body),
);
