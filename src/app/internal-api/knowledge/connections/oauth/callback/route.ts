import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { env } from "@/lib/env";
import { isActionFail, runAction } from "@/lib/http/action-result";
import { problemResponse } from "@/lib/http/problem";
import { completeKnowledgeOAuth, knowledgeOAuthReturn } from "@/lib/rag/sync/connections";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE)) return problemResponse(req, "FORBIDDEN");
  const params = req.nextUrl.searchParams;
  const state = params.get("state") ?? "";
  const storeId = await knowledgeOAuthReturn(state).catch(() => null);
  const result = await runAction(() =>
    completeKnowledgeOAuth({
      code: params.get("code") ?? "",
      state,
      error: params.get("error") ?? "",
    }),
  );
  const target = new URL(storeId ? `/knowledge/${encodeURIComponent(storeId)}` : "/knowledge", env.NEXT_PUBLIC_APP_URL);
  if (isActionFail(result)) {
    target.searchParams.set("connection", "failed");
    target.searchParams.set("reason", result.error);
  } else {
    target.searchParams.set("connection", "connected");
    target.searchParams.set("connectionId", result.connectionId);
  }
  return NextResponse.redirect(target);
}
