import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogging, saveLogging } from "@/lib/settings/logging-alerts";
import { loggingSettingsSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () => loadLogging());

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: loggingSettingsSchema },
  ({ body }) => saveLogging(body),
);
