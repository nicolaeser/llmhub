import { NextRequest } from "next/server";
import { requestDisplay } from "@/lib/export/display";
import { isActionFail, runAction } from "@/lib/http/action-result";
import { actionProblem } from "@/lib/http/problem";
import { usagePdf, usagePdfFile, usageReportData } from "@/lib/usage/usage-files";

export async function GET(req: NextRequest) {
  const days = Number(req.nextUrl.searchParams.get("days") ?? 14) || 14;
  const result = await runAction(() =>
    usageReportData({
      days,
      model: req.nextUrl.searchParams.get("model") ?? "",
      labelKey: req.nextUrl.searchParams.get("labelKey") ?? "",
      labelValue: req.nextUrl.searchParams.get("labelValue") ?? "",
    }),
  );
  if (isActionFail(result)) return actionProblem(req, result);
  return usagePdfFile(await usagePdf(result, await requestDisplay()));
}
