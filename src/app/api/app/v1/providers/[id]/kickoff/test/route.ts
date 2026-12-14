import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testWindowKickoff } from "@/lib/providers/window-kickoff";
import { kickoffTestSchema } from "@/schemas/app/providers";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema, body: kickoffTestSchema },
  ({ params, body }) => testWindowKickoff({ id: params.id, model: body.model, lastAttempt: body.lastAttempt }),
);
