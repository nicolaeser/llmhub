import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteMarkup, saveMarkup } from "@/lib/pricing/markups";
import { idParamsSchema } from "@/schemas/app/strict";
import { appMarkupSchema } from "@/schemas/app/usage";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.PRICING_MANAGE, platformOnly: true, params: idParamsSchema, body: appMarkupSchema },
  ({ params, body }) => saveMarkup({ ...body, id: params.id }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.PRICING_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteMarkup(params.id),
);
