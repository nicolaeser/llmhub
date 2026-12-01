import { corsPreflight } from "@/lib/oauth/errors";
import { registrationResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export function POST(req: Request) {
  return registrationResponse(req);
}

export function OPTIONS() {
  return corsPreflight();
}
