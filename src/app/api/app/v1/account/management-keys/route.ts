import { appRoute } from "@/lib/app-api/http";
import { createOwnManagementKey, loadOwnManagementKeys } from "@/lib/auth/account-console";
import { managementKeyCreateSchema } from "@/schemas/app/account";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadOwnManagementKeys());

export const POST = appRoute({ permission: null, body: managementKeyCreateSchema, stepUp: true }, ({ body }) =>
  createOwnManagementKey(body),
);
