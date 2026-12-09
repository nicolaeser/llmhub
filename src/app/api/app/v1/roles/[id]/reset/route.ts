import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resetConsoleRole } from "@/lib/auth/roles-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { roleResetSchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.ROLES_MANAGE, platformOnly: true, params: idParamsSchema, body: roleResetSchema },
  ({ params, body }) => resetConsoleRole(params.id, body.revision),
);
