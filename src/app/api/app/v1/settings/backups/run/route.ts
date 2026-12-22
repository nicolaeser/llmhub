import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { startBackup } from "@/lib/settings/backups";
import { emptyBodySchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: emptyBodySchema }, () => startBackup());
