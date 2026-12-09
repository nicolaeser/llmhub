import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assignConsoleUserAccess } from "@/lib/auth/users-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { userAccessBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.USERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: userAccessBodySchema,
  },
  ({ params, body }) => assignConsoleUserAccess({ ...body, userId: params.id }),
);
