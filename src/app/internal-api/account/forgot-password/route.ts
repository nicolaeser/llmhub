import { NextRequest, NextResponse } from "next/server";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { requestPasswordReset } from "@/lib/auth/self-service-requests";
import { env } from "@/lib/env";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { readJsonOr } from "@/lib/utils/json";

export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN");
  }
  try {
    return NextResponse.json(await requestPasswordReset(await readJsonOr(req, {}), req.headers));
  } catch (err) {
    return problemFromError(req, err);
  }
}
