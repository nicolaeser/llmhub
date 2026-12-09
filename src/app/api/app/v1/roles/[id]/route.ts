import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteConsoleRole, updateConsoleRole } from "@/lib/auth/roles-console";
import { idParamsSchema } from "@/schemas/app/strict";
import { roleUpdateBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.ROLES_MANAGE, platformOnly: true, params: idParamsSchema, body: roleUpdateBodySchema },
  ({ params, body }) => updateConsoleRole(params.id, body),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.ROLES_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteConsoleRole(params.id),
);
