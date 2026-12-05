import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { addBoost } from "@/lib/tenancy/budgets";
import { appBoostSchema, budgetParamsSchema } from "@/schemas/app/budgets";

export const POST = appRoute(
  { permission: PERMISSIONS.BUDGETS_MANAGE, params: budgetParamsSchema, body: appBoostSchema },
  ({ params, body }) => addBoost({ ...params, ...body }),
);
