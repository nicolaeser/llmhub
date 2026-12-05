import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { restoreConsoleUserCredentials } from "@/lib/auth/users-console";
import { emptyBodySchema } from "@/schemas/app/auth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: PERMISSIONS.USERS_MANAGE,
    platformOnly: true,
    params: idParamsSchema,
    body: emptyBodySchema,
  },
  ({ params }) => restoreConsoleUserCredentials(params.id),
);
