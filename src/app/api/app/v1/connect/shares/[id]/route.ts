import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteConnectShare, updateConnectShare } from "@/lib/connect/shares";
import { connectShareUpdateBodySchema } from "@/schemas/app/connect";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: connectShareUpdateBodySchema,
  },
  ({ params, body }) => updateConnectShare({ ...body, id: params.id }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteConnectShare(params.id),
);
