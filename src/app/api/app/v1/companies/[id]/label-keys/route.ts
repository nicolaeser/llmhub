import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { editCompanyLabels } from "@/lib/tenancy/company-console";
import { companyParamsSchema, labelKeysSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    params: companyParamsSchema,
    body: labelKeysSchema,
  },
  ({ params, body }) => editCompanyLabels({ orgId: params.id, keys: body.keys }),
);
