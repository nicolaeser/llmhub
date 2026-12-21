import { NextResponse, type NextRequest } from "next/server";
import { loadConnectStats } from "@/lib/connect/stats";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { connectStatsQuerySchema } from "@/schemas/app/connect";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const query = connectStatsQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams.entries()));
  if (!query.success) return problemResponse(req, "INVALID_PARAMETER", { detail: "days must be 7, 30 or 90" });
  try {
    return NextResponse.json(await loadConnectStats(query.data), { headers: { "cache-control": "no-store" } });
  } catch (err) {
    return problemFromError(req, err);
  }
}
