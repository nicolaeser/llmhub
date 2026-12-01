import { corsPreflight } from "@/lib/oauth/errors";
import { authorizationServerResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export function GET() {
  return authorizationServerResponse();
}

export function OPTIONS() {
  return corsPreflight();
}
