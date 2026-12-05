import type { NextRequest } from "next/server";
import { getSession } from "@/lib/auth/session";
import { downloadAttachment } from "@/lib/gateway/request-logs/log-export";
import { problemFromError, problemResponse } from "@/lib/http/problem";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  const { id } = await ctx.params;
  try {
    return await downloadAttachment(session, id);
  } catch (err) {
    return problemFromError(req, err);
  }
}
