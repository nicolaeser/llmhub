import type { NextRequest } from "next/server";
import { authorizeAppRequest } from "@/lib/app-api/authorization";

export const dynamic = "force-dynamic";

export function GET(req: NextRequest) {
  return authorizeAppRequest(req);
}
