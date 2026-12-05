import { NextRequest, NextResponse } from "next/server";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { registerAccount } from "@/lib/auth/self-service-requests";
import { env } from "@/lib/env";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { readJsonOr } from "@/lib/utils/json";

export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) return problemResponse(req, "FORBIDDEN");
  try {
    await registerAccount(await readJsonOr(req, null), req.headers);
    return NextResponse.json({ redirect: "/account/login" });
  } catch (err) {
    return problemFromError(req, err);
  }
}
