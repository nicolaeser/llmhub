import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resumeKey } from "@/lib/keys/manage";
import { emptyBodySchema } from "@/schemas/app/auth";
import { keyParamsSchema } from "@/schemas/app/keys";

export const POST = appRoute(
  { permission: PERMISSIONS.KEYS_MANAGE, params: keyParamsSchema, body: emptyBodySchema },
  ({ params }) => resumeKey(params.id),
);
