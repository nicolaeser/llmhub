import { corsPreflight } from "@/lib/oauth/errors";
import { protectedResourceResponse } from "@/lib/oauth/http";

export const dynamic = "force-dynamic";

export function GET() {
  return protectedResourceResponse("");
}

export function OPTIONS() {
  return corsPreflight();
}
