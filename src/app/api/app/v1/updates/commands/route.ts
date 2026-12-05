import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { requestUpdaterCommand } from "@/lib/updates/updater";
import { updaterCommandBodySchema } from "@/schemas/app/account";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: PERMISSIONS.SETTINGS_MANAGE, body: updaterCommandBodySchema }, ({ body }) =>
  requestUpdaterCommand(body.action),
);
