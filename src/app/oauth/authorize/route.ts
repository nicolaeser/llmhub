import { authorizeResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return authorizeResponse(req);
}
