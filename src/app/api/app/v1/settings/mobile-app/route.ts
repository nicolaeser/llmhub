import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadMobileAppSettings, saveMobileAppSettings } from "@/lib/settings/mobile-app";
import { mobileAppSettingsSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () =>
  loadMobileAppSettings(),
);

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: mobileAppSettingsSchema },
  ({ body }) => saveMobileAppSettings(body),
);
