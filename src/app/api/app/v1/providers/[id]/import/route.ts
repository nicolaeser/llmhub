import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { importProviderModels } from "@/lib/providers/connections";
import { providerImportBodySchema } from "@/schemas/app/providers";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: providerImportBodySchema,
  },
  ({ params, body }) => importProviderModels({ ...body, id: params.id }),
);
