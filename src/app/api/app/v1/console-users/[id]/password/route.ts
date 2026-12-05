import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setConsoleUserPassword } from "@/lib/auth/users-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { userPasswordBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.USERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: userPasswordBodySchema,
    stepUp: true,
  },
  ({ params, body }) => setConsoleUserPassword({ ...body, userId: params.id }),
);
