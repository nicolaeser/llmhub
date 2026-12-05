import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setConsoleEmergencyAccess } from "@/lib/auth/users-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { emergencyAccessBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: PERMISSIONS.USERS_SECURITY,
    platformOnly: true,
    params: idParamsSchema,
    body: emergencyAccessBodySchema,
    stepUp: true,
  },
  ({ params, body }) => setConsoleEmergencyAccess({ ...body, userId: params.id }),
);
