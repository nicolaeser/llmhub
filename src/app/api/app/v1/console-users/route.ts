import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadUsersConsole } from "@/lib/auth/users";
import { createConsoleUser } from "@/lib/auth/users-console";
import { userCreateBodySchema } from "@/schemas/app/users";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.USERS_READ, platformOnly: true }, () => loadUsersConsole());

export const POST = appRoute(
  { permission: PERMISSIONS.USERS_MANAGE, platformOnly: true, body: userCreateBodySchema },
  ({ body }) => createConsoleUser(body),
);
