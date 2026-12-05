import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testStorageSettings } from "@/lib/settings/storage";
import { storageSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: storageSettingsBodySchema },
  ({ body }) => testStorageSettings(body),
);
