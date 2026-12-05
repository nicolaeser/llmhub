import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { patchModelGroup } from "@/lib/models/group-patch";
import { deleteModelGroup } from "@/lib/models/groups";
import { aliasParamsSchema, modelGroupPatchSchema } from "@/schemas/app/models";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, params: aliasParamsSchema, body: modelGroupPatchSchema },
  ({ params, body }) => patchModelGroup(params.alias, body),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, params: aliasParamsSchema },
  ({ params }) => deleteModelGroup(params.alias),
);
