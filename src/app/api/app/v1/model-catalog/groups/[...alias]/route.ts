import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { patchCatalogGroup } from "@/lib/models/catalog-patch";
import { aliasParamsSchema, catalogGroupPatchSchema } from "@/schemas/app/models";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  {
    permission: PERMISSIONS.MODELS_MANAGE,
    platformOnly: true,
    params: aliasParamsSchema,
    body: catalogGroupPatchSchema,
  },
  ({ params, body }) => patchCatalogGroup(params.alias, body),
);
