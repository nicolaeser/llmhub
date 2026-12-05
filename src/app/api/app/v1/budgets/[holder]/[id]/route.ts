import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadBudget, setBudget } from "@/lib/tenancy/budgets";
import { appBudgetSchema, budgetParamsSchema } from "@/schemas/app/budgets";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.BUDGETS_MANAGE, params: budgetParamsSchema }, ({ params }) =>
  loadBudget(params),
);

export const PUT = appRoute(
  { permission: PERMISSIONS.BUDGETS_MANAGE, params: budgetParamsSchema, body: appBudgetSchema },
  ({ params, body }) => setBudget({ ...params, ...body }),
);
