import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteCompanyReport, updateCompanyReport } from "@/lib/reports/company-reports";
import { reportParamsSchema, usageReportBodySchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

const REPORTS = [PERMISSIONS.BUDGETS_MANAGE, PERMISSIONS.SPEND_READ_ALL];

export const PATCH = appRoute(
  { permission: REPORTS, params: reportParamsSchema, body: usageReportBodySchema },
  ({ params, body }) => updateCompanyReport(params.id, params.reportId, body),
);

export const DELETE = appRoute({ permission: REPORTS, params: reportParamsSchema }, ({ params }) =>
  deleteCompanyReport(params.id, params.reportId),
);
