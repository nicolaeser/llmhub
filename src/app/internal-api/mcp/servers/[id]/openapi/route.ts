import type { NextRequest } from "next/server";
import { getSession } from "@/lib/auth/session";
import { companyOf } from "@/lib/auth/scope";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { exportHostedOpenApi, openApiFileResponse } from "@/lib/mcp/hosted-manage";
import { managesMcp } from "@/lib/mcp/scope";
import { openApiExportQuerySchema } from "@/schemas/mcp-verify";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!managesMcp(session)) return problemResponse(req, "FORBIDDEN");
  if (companyOf(session)) return problemResponse(req, "PLATFORM_ONLY");
  const query = openApiExportQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams.entries()));
  if (!query.success) return problemResponse(req, "INVALID_PARAMETER", { detail: "format must be json or yaml" });
  const { id } = await ctx.params;
  try {
    return openApiFileResponse(await exportHostedOpenApi({ serverId: id }, query.data.format));
  } catch (err) {
    return problemFromError(req, err);
  }
}
