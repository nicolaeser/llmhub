import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadCatalogSettings, saveCatalogSettings } from "@/lib/settings/catalog";
import { catalogSettingsBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () => loadCatalogSettings());

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: catalogSettingsBodySchema },
  ({ body }) => saveCatalogSettings(body),
);
