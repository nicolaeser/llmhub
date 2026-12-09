import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveBudgetAlerts } from "@/lib/tenancy/budgets";
import { appBudgetAlertsSchema } from "@/schemas/app/budgets";

export const PUT = appRoute(
  { permission: PERMISSIONS.BUDGETS_MANAGE, platformOnly: true, body: appBudgetAlertsSchema },
  ({ body }) => saveBudgetAlerts(body.thresholds),
);
