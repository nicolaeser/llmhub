import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveCompanyTeam } from "@/lib/tenancy/company-console";
import { companyParamsSchema, departmentCreateSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    params: companyParamsSchema,
    body: departmentCreateSchema,
  },
  ({ params, body }) => saveCompanyTeam({ ...body, orgId: params.id }),
);
