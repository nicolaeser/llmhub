import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadCache, saveCache } from "@/lib/settings/caching";
import { cacheSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () => loadCache());

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: cacheSettingsBodySchema },
  ({ body }) => saveCache(body),
);
