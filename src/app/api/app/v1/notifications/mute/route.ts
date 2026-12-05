import { appRoute } from "@/lib/app-api/http";
import { muteNotifications, unmuteNotifications } from "@/lib/notifications/preferences";
import { notificationMuteSchema } from "@/schemas/app/notifications";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: null, body: notificationMuteSchema }, ({ principal, body }) =>
  muteNotifications(principal, body.minutes),
);

export const DELETE = appRoute({ permission: null, status: 204 }, ({ principal }) => unmuteNotifications(principal));
