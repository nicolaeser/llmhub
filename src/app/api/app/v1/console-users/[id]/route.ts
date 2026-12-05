import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteConsoleUser } from "@/lib/auth/users-console";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: PERMISSIONS.USERS_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteConsoleUser(params.id),
);
