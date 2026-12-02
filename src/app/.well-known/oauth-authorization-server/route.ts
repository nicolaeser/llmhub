import { preflight, publicJson } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { authorizationServerMetadata } from "@/lib/oauth/metadata";

export const dynamic = "force-dynamic";

export function GET() {
  return publicJson(authorizationServerMetadata(oauthIssuer()));
}

export const OPTIONS = preflight;
