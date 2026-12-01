import { corsPreflight } from "@/lib/oauth/errors";
import { revocationResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return revocationResponse(req);
}

export function OPTIONS() {
  return corsPreflight();
}
