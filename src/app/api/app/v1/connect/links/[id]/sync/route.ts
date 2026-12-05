import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { syncConnectLinkNow } from "@/lib/connect/links";
import { connectEmptySchema } from "@/schemas/app/connect";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const maxDuration = 60;

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema, body: connectEmptySchema },
  ({ params }) => syncConnectLinkNow(params.id),
);
