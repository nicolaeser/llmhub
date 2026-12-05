import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadCompanyPolicies } from "@/lib/settings/guardrail-policies";
import { companyParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, params: companyParamsSchema }, ({ params }) =>
  loadCompanyPolicies(params.id),
);
