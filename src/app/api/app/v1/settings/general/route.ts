import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadGeneralSettings, saveGeneralSettings } from "@/lib/settings/general";
import { generalSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () => loadGeneralSettings());

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: generalSettingsBodySchema },
  ({ body }) => saveGeneralSettings(body),
);
