import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { patchCatalogEntry } from "@/lib/models/catalog-patch";
import { catalogEntryPatchSchema } from "@/schemas/app/models";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, body: catalogEntryPatchSchema },
  ({ body }) => patchCatalogEntry(body),
);
