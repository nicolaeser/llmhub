import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { renewConnectShareToken } from "@/lib/connect/shares";
import { connectShareRenewBodySchema } from "@/schemas/app/connect";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: connectShareRenewBodySchema,
    stepUp: true,
  },
  ({ params, body }) => renewConnectShareToken({ ...body, id: params.id }),
);
