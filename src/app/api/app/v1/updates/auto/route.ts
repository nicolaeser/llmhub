import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setAutoUpdate } from "@/lib/updates/updater";
import { autoUpdateSchema } from "@/schemas/app/account";

export const dynamic = "force-dynamic";

export const PUT = appRoute({ permission: PERMISSIONS.SETTINGS_MANAGE, body: autoUpdateSchema }, ({ body }) =>
  setAutoUpdate(body.enabled),
);
