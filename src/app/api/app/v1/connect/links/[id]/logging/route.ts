import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setConnectLinkLogging } from "@/lib/connect/links";
import { connectLinkLoggingBodySchema } from "@/schemas/app/connect";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const maxDuration = 60;

export const PUT = appRoute(
  {
    permission: PERMISSIONS.PROVIDERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: connectLinkLoggingBodySchema,
  },
  ({ params, body }) => setConnectLinkLogging({ ...body, id: params.id }),
);
