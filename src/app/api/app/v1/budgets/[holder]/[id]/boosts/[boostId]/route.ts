import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { removeBoost } from "@/lib/tenancy/budgets";
import { boostParamsSchema } from "@/schemas/app/budgets";

export const DELETE = appRoute({ permission: PERMISSIONS.BUDGETS_MANAGE, params: boostParamsSchema }, ({ params }) =>
  removeBoost(params.boostId, params.kind, params.id),
);
