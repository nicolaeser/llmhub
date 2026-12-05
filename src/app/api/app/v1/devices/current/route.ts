import { appRoute } from "@/lib/app-api/http";
import { registerPushDevice, removePushDevice } from "@/lib/notifications/preferences";
import { pushDeviceSchema } from "@/schemas/app/notifications";

export const dynamic = "force-dynamic";

export const PUT = appRoute({ permission: null, body: pushDeviceSchema }, ({ principal, body }) =>
  registerPushDevice(principal, body),
);

export const DELETE = appRoute({ permission: null, status: 204 }, ({ principal }) => removePushDevice(principal));
