import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { sendCompanyReportNow } from "@/lib/reports/company-reports";
import { emptyBodySchema } from "@/schemas/app/auth";
import { reportParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.BUDGETS_MANAGE, PERMISSIONS.SPEND_READ_ALL],
    params: reportParamsSchema,
    body: emptyBodySchema,
  },
  ({ params }) => sendCompanyReportNow(params.id, params.reportId),
);
