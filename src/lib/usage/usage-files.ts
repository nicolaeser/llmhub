import "server-only";
import { NextResponse } from "next/server";
import db from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { spendScope } from "@/lib/auth/scope";
import { toCsv } from "@/lib/export/csv";
import { exportIdentity } from "@/lib/export/identity";
import { usageStatsPdf } from "@/lib/export/usage-pdf";
import { loadUsage, loadUsageFor } from "@/lib/usage/dashboard";
import { chargebackColumns, chargebackTable } from "@/lib/usage/usage-stats";
import type { AuthenticatedSession } from "@/types/auth";
import type { DisplayContext } from "@/types/i18n";
import type { UsageQuery } from "@/types/usage";

type UsagePdfQuery = Partial<Pick<UsageQuery, "days" | "model" | "labelKey" | "labelValue">>;

const toDate = (day: string) => new Date(`${day}T00:00:00Z`);

async function viewerScope(session: AuthenticatedSession) {
  const scope = spendScope(session);
  const company = scope.orgId
    ? await db.orm.public.Organization.where({ id: scope.orgId }).select("alias").first()
    : null;
  return {
    hasCompany: scope.orgId ? "yes" : "no",
    company: company?.alias || scope.orgId || "",
    own: scope.userId ? "yes" : "no",
    user: session.user.username,
  };
}

export async function chargebackCsv(query: Partial<UsageQuery>): Promise<string> {
  const result = await loadUsage(query);
  const columns = chargebackColumns(result.purchase !== null, Boolean(result.labelKey));
  return toCsv(chargebackTable(result.chargeback, result.names, result.labelKey), columns);
}

export function chargebackFile(csv: string): NextResponse {
  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="llmhub-chargeback.csv"',
    },
  });
}

export async function usageReportData(query: UsagePdfQuery) {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const [usage, viewer] = await Promise.all([loadUsageFor(session, query), viewerScope(session)]);
  return { ...usage, viewer };
}

export async function usagePdf(
  result: Awaited<ReturnType<typeof usageReportData>>,
  display: DisplayContext,
): Promise<Uint8Array> {
  const [t, tCommon] = await Promise.all([display.translator("Usage"), display.translator("Common")]);
  const { format } = display;
  const first = result.daily[0]?.day;
  const last = result.daily.at(-1)?.day;
  const filters = [
    ...(result.model ? [t("pdf.filter", { model: result.model })] : []),
    ...(result.labelValue ? [t("pdf.labelFilter", { key: result.labelKey, value: result.labelValue })] : []),
  ];
  const identity = exportIdentity();
  return usageStatsPdf({
    stats: { ...result, byLabel: result.labelKey ? [{ key: result.labelKey, rows: result.byLabel }] : [] },
    t,
    format,
    brand: tCommon("appName"),
    instance: identity.instance,
    edition: identity.edition,
    period: t("pdf.period", {
      days: result.days,
      range: first && last ? format.dateTimeRange(toDate(first), toDate(last), "short", { timeZone: "UTC" }) : "",
    }),
    scope: t("pdf.scope", result.viewer),
    filter: filters.length ? format.list(filters, "enumeration") : undefined,
    generatedAt: display.now,
    dayDate: toDate,
  });
}

export function usagePdfFile(pdf: Uint8Array): NextResponse {
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="llmhub-usage.pdf"',
    },
  });
}

export async function usagePdfDownload(query: UsagePdfQuery, display: DisplayContext): Promise<NextResponse> {
  return usagePdfFile(await usagePdf(await usageReportData(query), display));
}

export async function chargebackDownload(query: Partial<UsageQuery>): Promise<NextResponse> {
  return chargebackFile(await chargebackCsv(query));
}
