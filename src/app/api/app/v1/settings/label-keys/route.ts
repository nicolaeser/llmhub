import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { savePlatformLabelKeys } from "@/lib/settings/request-labels";
import { labelKeysBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: labelKeysBodySchema },
  ({ body }) => savePlatformLabelKeys(body.keys),
);
