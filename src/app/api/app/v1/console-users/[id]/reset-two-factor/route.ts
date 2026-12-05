import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resetConsoleUserTwoFactor } from "@/lib/auth/users-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { userSecurityResetBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: PERMISSIONS.USERS_SECURITY,
    platformOnly: true,
    params: idParamsSchema,
    body: userSecurityResetBodySchema,
    stepUp: true,
  },
  ({ params, body }) => resetConsoleUserTwoFactor({ ...body, userId: params.id }),
);
