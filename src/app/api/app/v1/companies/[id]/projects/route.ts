import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveCompanyProject } from "@/lib/tenancy/company-console";
import { companyParamsSchema, projectCreateSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    params: companyParamsSchema,
    body: projectCreateSchema,
  },
  ({ params, body }) => saveCompanyProject({ ...body, orgId: params.id }),
);
