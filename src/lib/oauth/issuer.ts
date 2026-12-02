import "server-only";
import { env } from "@/lib/env";
import { issuerOf } from "@/lib/oauth/resource";

export function oauthIssuer(): string {
  return issuerOf(env.NEXT_PUBLIC_APP_URL);
}
