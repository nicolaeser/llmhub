import { NextRequest, NextResponse } from "next/server";
import { env } from "@/lib/env";
import { isActionFail, runAction } from "@/lib/http/action-result";
import { completeMcpOAuth } from "@/lib/mcp/server-oauth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const result = await runAction(() =>
    completeMcpOAuth({
      code: params.get("code") ?? "",
      state: params.get("state") ?? "",
      iss: params.get("iss"),
      error: params.get("error") ?? "",
    }),
  );
  if (isActionFail(result)) {
    const failed = new URL("/mcp", env.NEXT_PUBLIC_APP_URL);
    failed.searchParams.set("oauth", "failed");
    failed.searchParams.set("reason", result.error);
    return NextResponse.redirect(failed);
  }
  const target = new URL(`/mcp/${encodeURIComponent(result.server.id)}`, env.NEXT_PUBLIC_APP_URL);
  target.searchParams.set("tab", result.instanceId ? "instances" : "connection");
  if (result.instanceId) target.searchParams.set("instance", result.instanceId);
  target.searchParams.set("oauth", "connected");
  target.searchParams.set("server", result.server.id);
  return NextResponse.redirect(target);
}
