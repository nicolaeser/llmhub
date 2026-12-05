import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteConnectLink, renameConnectLink } from "@/lib/connect/links";
import { connectLinkRenameBodySchema } from "@/schemas/app/connect";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: connectLinkRenameBodySchema,
  },
  ({ params, body }) => renameConnectLink({ ...body, id: params.id }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteConnectLink(params.id),
);
