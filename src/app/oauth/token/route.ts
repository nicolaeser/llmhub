import { corsPreflight } from "@/lib/oauth/errors";
import { tokenResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return tokenResponse(req);
}

export function OPTIONS() {
  return corsPreflight();
}
