import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadStorageSettings, saveStorageSettings } from "@/lib/settings/storage";
import { storageSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () => loadStorageSettings());

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: storageSettingsBodySchema },
  ({ body }) => saveStorageSettings(body),
);
