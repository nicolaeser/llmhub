import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadBackups, saveBackups } from "@/lib/settings/backups";
import { backupSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () => loadBackups());

export const PUT = appRoute({ permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: backupSettingsBodySchema }, ({ body }) =>
  saveBackups(body),
);
