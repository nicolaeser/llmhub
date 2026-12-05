import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { restoreConsoleRoleTemplate } from "@/lib/auth/roles-console";
import { emptyBodySchema } from "@/schemas/app/auth";
import { roleTemplateParamsSchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.ROLES_MANAGE, platformOnly: true, params: roleTemplateParamsSchema, body: emptyBodySchema },
  ({ params }) => restoreConsoleRoleTemplate(params.key),
);
