import type { NextRequest } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { requestDisplay } from "@/lib/export/display";
import { exportRequestLog, isRequestLogExportFormat } from "@/lib/export/request-log-export";
import { problemFromError, problemResponse } from "@/lib/http/problem";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.SPEND_READ)) {
    return problemResponse(req, "FORBIDDEN");
  }
  const format = req.nextUrl.searchParams.get("format") ?? "pdf";
  if (!isRequestLogExportFormat(format)) {
    return problemResponse(req, "INVALID_PARAMETER", { detail: "format must be pdf, md, or json" });
  }
  const { id } = await ctx.params;
  try {
    return await exportRequestLog(session, id, format, requestDisplay);
  } catch (err) {
    return problemFromError(req, err);
  }
}
