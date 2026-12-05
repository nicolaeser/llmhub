import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveCompanyMember } from "@/lib/tenancy/company-console";
import { companyParamsSchema, personCreateSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    params: companyParamsSchema,
    body: personCreateSchema,
  },
  ({ params, body }) => saveCompanyMember({ ...body, orgId: params.id }),
);
