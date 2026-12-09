import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { companyOf } from "@/lib/auth/scope";
import { env } from "@/lib/env";
import { readForm } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { startMcpBuildFromForm } from "@/lib/mcp/draft-form";
import { managesMcp } from "@/lib/mcp/scope";
import { MAX_BUILDER_REQUEST_BYTES } from "@/schemas/mcp";

export const maxDuration = 120;

export async function POST(req: Request) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!managesMcp(session)) return problemResponse(req, "FORBIDDEN");
  if (companyOf(session)) return problemResponse(req, "PLATFORM_ONLY");
  try {
    const form = await readForm(req, MAX_BUILDER_REQUEST_BYTES);
    const started = await startMcpBuildFromForm(form);
    return NextResponse.json(started, { status: 202, headers: { "cache-control": "no-store" } });
  } catch (err) {
    return problemFromError(req, err);
  }
}
