import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteTemplate, updateTemplate } from "@/lib/models/templates";
import { templateUpdateBodySchema } from "@/schemas/app/models";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, params: idParamsSchema, body: templateUpdateBodySchema },
  ({ params, body }) => updateTemplate({ ...body, id: params.id }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteTemplate(params.id),
);
