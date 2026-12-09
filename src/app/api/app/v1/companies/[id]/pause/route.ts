import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { pauseCompanyNode } from "@/lib/tenancy/company-console";
import { companyParamsSchema, pauseHoursSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    platformOnly: true,
    params: companyParamsSchema,
    body: pauseHoursSchema,
  },
  ({ params, body }) => pauseCompanyNode({ kind: "org", id: params.id, orgId: params.id, hours: body.hours }),
);
