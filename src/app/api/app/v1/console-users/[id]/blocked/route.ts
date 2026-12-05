import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setConsoleUserBlocked } from "@/lib/auth/users-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { userBlockedSchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.USERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: userBlockedSchema,
  },
  ({ params, body }) => setConsoleUserBlocked(params.id, body.blocked),
);
