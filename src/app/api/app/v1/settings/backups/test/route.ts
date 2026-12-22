import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testBackups } from "@/lib/settings/backups";
import { backupSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: backupSettingsBodySchema }, ({ body }) =>
  testBackups(body),
);
