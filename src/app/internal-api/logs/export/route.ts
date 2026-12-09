import type { NextRequest } from "next/server";
import { getSession } from "@/lib/auth/session";
import { exportLogs } from "@/lib/gateway/request-logs/log-export";
import { problemFromError, problemResponse } from "@/lib/http/problem";

export async function GET(req: NextRequest) {
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  try {
    return await exportLogs(session, Object.fromEntries(req.nextUrl.searchParams));
  } catch (err) {
    return problemFromError(req, err);
  }
}
