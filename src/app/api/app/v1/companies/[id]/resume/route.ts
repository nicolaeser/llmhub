import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resumeCompanyNode } from "@/lib/tenancy/company-console";
import { emptyBodySchema } from "@/schemas/app/auth";
import { companyParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    platformOnly: true,
    params: companyParamsSchema,
    body: emptyBodySchema,
  },
  ({ params }) => resumeCompanyNode({ kind: "org", id: params.id, orgId: params.id }),
);
