import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { pauseKey } from "@/lib/keys/manage";
import { appKeyPauseSchema, keyParamsSchema } from "@/schemas/app/keys";

export const POST = appRoute(
  { permission: PERMISSIONS.KEYS_MANAGE, params: keyParamsSchema, body: appKeyPauseSchema },
  ({ params, body }) => pauseKey({ id: params.id, hours: body.hours }),
);
