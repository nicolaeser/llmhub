import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createCompanyReport } from "@/lib/reports/company-reports";
import { companyParamsSchema, usageReportBodySchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.BUDGETS_MANAGE, PERMISSIONS.SPEND_READ_ALL],
    params: companyParamsSchema,
    body: usageReportBodySchema,
  },
  ({ params, body }) => createCompanyReport(params.id, body),
);
