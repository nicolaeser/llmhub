import "server-only";
import { bearerToken } from "@/lib/http/api";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { bearerChallenge } from "@/lib/oauth/resource";
import type { McpEndpointScope } from "@/types/mcp";

export async function withMcpChallenge(req: Request, res: Response, scope: McpEndpointScope): Promise<Response> {
  if (res.status !== 401 || res.headers.has("www-authenticate")) return res;
  let description = "";
  if (bearerToken(req)) {
    const body = (await res
      .clone()
      .json()
      .catch(() => null)) as { error?: { message?: unknown } } | null;
    description = typeof body?.error?.message === "string" ? body.error.message : "invalid token";
  }
  const header = bearerChallenge(oauthIssuer(), scope, description ? { code: "invalid_token", description } : undefined);
  const headers = new Headers(res.headers);
  headers.set("www-authenticate", header);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
