import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadRolesConsole } from "@/lib/auth/roles";
import { createConsoleRole } from "@/lib/auth/roles-console";
import { roleCreateBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.ROLES_MANAGE, platformOnly: true }, () => loadRolesConsole());

export const POST = appRoute(
  { permission: PERMISSIONS.ROLES_MANAGE, platformOnly: true, body: roleCreateBodySchema },
  ({ body }) => createConsoleRole(body),
);
