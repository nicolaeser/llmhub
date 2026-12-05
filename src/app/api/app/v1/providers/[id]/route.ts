import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteProvider, updateProvider } from "@/lib/providers/connections";
import { providerUpdateBodySchema } from "@/schemas/app/providers";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: providerUpdateBodySchema,
  },
  ({ params, body }) => updateProvider({ ...body, id: params.id }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteProvider(params.id),
);
