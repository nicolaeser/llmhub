import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveWindowKickoff } from "@/lib/providers/account-routing";
import { routingParamsSchema, kickoffSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: routingParamsSchema, body: kickoffSchema },
  ({ params, body }) => saveWindowKickoff({ kind: params.kind, model: body.model }),
);
