import { deleteMediaPrice, putMediaPrice } from "@/lib/app-api/media";
import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { mediaPriceBodySchema } from "@/schemas/app/media";
import { aliasParamsSchema } from "@/schemas/app/models";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, params: aliasParamsSchema, body: mediaPriceBodySchema },
  ({ params, body }) => putMediaPrice(params.alias, body.rates),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, params: aliasParamsSchema },
  ({ params }) => deleteMediaPrice(params.alias),
);
