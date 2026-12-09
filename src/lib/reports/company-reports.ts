import "server-only";
import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteReport, saveReport, sendReportNow } from "@/lib/reports/manage";
import { assertCompanyChild } from "@/lib/tenancy/company-children";

async function reportOf(orgId: string, reportId: string) {
  await requirePermission(PERMISSIONS.BUDGETS_MANAGE);
  await assertCompanyChild("report", reportId, orgId);
}

export async function createCompanyReport(orgId: string, input: Record<string, unknown>) {
  return saveReport({ ...input, orgId });
}

export async function updateCompanyReport(orgId: string, reportId: string, input: Record<string, unknown>) {
  await reportOf(orgId, reportId);
  return saveReport({ ...input, id: reportId, orgId });
}

export async function deleteCompanyReport(orgId: string, reportId: string) {
  await reportOf(orgId, reportId);
  return deleteReport(reportId);
}

export async function sendCompanyReportNow(orgId: string, reportId: string) {
  await reportOf(orgId, reportId);
  return sendReportNow(reportId);
}
