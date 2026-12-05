import { NextRequest } from "next/server";
import { isActionFail, runAction } from "@/lib/http/action-result";
import { actionProblem } from "@/lib/http/problem";
import { chargebackCsv, chargebackFile } from "@/lib/usage/usage-files";

export async function GET(req: NextRequest) {
  const days = Number(req.nextUrl.searchParams.get("days") ?? 30) || 30;
  const result = await runAction(() =>
    chargebackCsv({
      days,
      model: req.nextUrl.searchParams.get("model") ?? "",
      teamId: req.nextUrl.searchParams.get("teamId") ?? "",
      orgId: req.nextUrl.searchParams.get("orgId") ?? "",
      projectId: req.nextUrl.searchParams.get("projectId") ?? "",
      memberId: req.nextUrl.searchParams.get("memberId") ?? "",
      keyId: req.nextUrl.searchParams.get("keyId") ?? "",
      userId: req.nextUrl.searchParams.get("userId") ?? "",
      labelKey: req.nextUrl.searchParams.get("labelKey") ?? "",
      labelValue: req.nextUrl.searchParams.get("labelValue") ?? "",
    }),
  );
  if (isActionFail(result)) return actionProblem(req, result);
  return chargebackFile(result);
}
