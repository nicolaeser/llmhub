import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { revokeConsoleUserSessions } from "@/lib/auth/users-console";
import { emptyBodySchema } from "@/schemas/app/auth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: PERMISSIONS.USERS_SECURITY,
    platformOnly: true,
    params: idParamsSchema,
    body: emptyBodySchema,
  },
  ({ params }) => revokeConsoleUserSessions(params.id),
);
