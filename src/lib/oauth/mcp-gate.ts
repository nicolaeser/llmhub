import "server-only";
import { admitRequest, allowServing, gateRequest } from "@/lib/gateway/access/gate";
import { gatewayRoute } from "@/lib/gateway/endpoints/pipeline";
import { GateError } from "@/lib/gateway/errors";
import { bearerToken } from "@/lib/http/api";
import { OAUTH_SCOPES, WRITE_SCOPE, isAccessToken, resourceMetadataUrl } from "@/lib/oauth/config";
import { authenticateAccessToken } from "@/lib/oauth/resource";
import type { Principal } from "@/types/gateway";
import type { OAuthResource } from "@/types/oauth";

const failures = new WeakMap<Request, GateError>();

function quoted(value: string): string {
  return `"${value.replace(/["\\]/g, "")}"`;
}

export function bearerChallengeHeader(input: {
  resource: OAuthResource;
  status: number;
  presented: boolean;
  failure: GateError | null;
  base?: string;
}): string | null {
  if (input.failure?.code === "insufficient_scope") {
    return [
      `Bearer error="insufficient_scope"`,
      `scope=${quoted(OAUTH_SCOPES.join(" "))}`,
      `resource_metadata=${quoted(resourceMetadataUrl(input.resource, input.base))}`,
      `error_description=${quoted(input.failure.message)}`,
    ].join(", ");
  }
  if (input.status !== 401) return null;
  return [
    `Bearer resource_metadata=${quoted(resourceMetadataUrl(input.resource, input.base))}`,
    `scope=${quoted(OAUTH_SCOPES.join(" "))}`,
    ...(input.presented ? [`error="invalid_token"`] : []),
  ].join(", ");
}

export async function gateMcpRequest(req: Request, resource: OAuthResource): Promise<Principal> {
  const token = bearerToken(req);
  if (!isAccessToken(token)) return gateRequest(req);
  allowServing();
  return admitRequest(req, await authenticateAccessToken(token, resource), "api");
}

export function mcpRoute(resource: OAuthResource, handle: (req: Request) => Promise<Response>): (req: Request) => Promise<Response> {
  const route = gatewayRoute(async (req) => {
    try {
      return await handle(req);
    } catch (err) {
      if (err instanceof GateError) failures.set(req, err);
      throw err;
    }
  });
  return async (req) => {
    const res = await route(req);
    const failure = failures.get(req) ?? null;
    if (res.status !== 401 && failure?.code !== "insufficient_scope") return res;
    const header = bearerChallengeHeader({
      resource,
      status: res.status,
      presented: bearerToken(req) !== "",
      failure,
    });
    if (header) res.headers.set("WWW-Authenticate", header);
    return res;
  };
}

export function requireToolScope(principal: Principal, readOnly: boolean): void {
  if (!principal.connectedApp || readOnly || principal.connectedApp.scopes.includes(WRITE_SCOPE)) return;
  throw new GateError(403, "insufficient_scope", "this tool needs the mcp:write scope");
}
