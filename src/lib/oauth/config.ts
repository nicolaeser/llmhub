import { env } from "@/lib/env";
import type { OAuthResource, OAuthScope } from "@/types/oauth";

export const OAUTH_SCOPES = ["mcp:read", "mcp:write"] as const satisfies readonly OAuthScope[];
export const READ_SCOPE: OAuthScope = "mcp:read";
export const WRITE_SCOPE: OAuthScope = "mcp:write";

export const MCP_RESOURCE_PATHS = {
  hub: "/api/v1/mcp",
  integrations: "/api/v1/integrations/mcp",
} as const satisfies Record<OAuthResource, string>;

export const OAUTH_PATHS = {
  authorize: "/oauth/authorize",
  consent: "/oauth/consent",
  exchange: "/oauth/token",
  register: "/oauth/register",
  revoke: "/oauth/revoke",
} as const;

export const PROTECTED_RESOURCE_WELL_KNOWN = "/.well-known/oauth-protected-resource";
export const AUTHORIZATION_SERVER_WELL_KNOWN = "/.well-known/oauth-authorization-server";

export const ACCESS_TOKEN_PREFIX = "lha_";
export const REFRESH_TOKEN_PREFIX = "lhr_";
export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 60 * 1000;
export const REQUEST_TTL_MS = 10 * 60 * 1000;
export const METADATA_FRESH_MS = 5 * 60 * 1000;
export const METADATA_STALE_MS = 24 * 60 * 60 * 1000;
export const LAST_USED_STEP_MS = 60 * 1000;

export function appBase(base: string = env.NEXT_PUBLIC_APP_URL): string {
  return base.replace(/\/+$/, "");
}

export function issuer(base?: string): string {
  return appBase(base);
}

export function oauthUrl(path: string, base?: string): string {
  return `${appBase(base)}${path}`;
}

export function resourceUrl(resource: OAuthResource, base?: string): string {
  return oauthUrl(MCP_RESOURCE_PATHS[resource], base);
}

export function resourceMetadataUrl(resource: OAuthResource, base?: string): string {
  const url = new URL(resourceUrl(resource, base));
  return `${url.origin}${PROTECTED_RESOURCE_WELL_KNOWN}${url.pathname}`;
}

export function resourceOf(value: string, base?: string): OAuthResource | null {
  const trimmed = value.trim().replace(/\/+$/, "");
  for (const resource of Object.keys(MCP_RESOURCE_PATHS) as OAuthResource[]) {
    if (trimmed === resourceUrl(resource, base)) return resource;
  }
  return null;
}

export function resourceForPath(path: string): OAuthResource | null {
  const trimmed = `/${path.replace(/^\/+|\/+$/g, "")}`;
  for (const [resource, resourcePath] of Object.entries(MCP_RESOURCE_PATHS) as [OAuthResource, string][]) {
    if (trimmed === resourcePath) return resource;
  }
  return null;
}

export function parseScopes(raw: string): OAuthScope[] | null {
  const requested = raw.split(/\s+/).filter(Boolean);
  const scopes: OAuthScope[] = [];
  for (const item of requested) {
    const scope = OAUTH_SCOPES.find((known) => known === item);
    if (!scope) return null;
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return scopes.length ? OAUTH_SCOPES.filter((scope) => scopes.includes(scope)) : [...OAUTH_SCOPES];
}

export function scopeString(scopes: readonly string[]): string {
  return OAUTH_SCOPES.filter((scope) => scopes.includes(scope)).join(" ");
}

export function scopesOf(value: string): OAuthScope[] {
  return OAUTH_SCOPES.filter((scope) => value.split(/\s+/).includes(scope));
}

export function isOAuthToken(token: string): boolean {
  return token.startsWith(ACCESS_TOKEN_PREFIX) || token.startsWith(REFRESH_TOKEN_PREFIX);
}

export function isAccessToken(token: string): boolean {
  return token.startsWith(ACCESS_TOKEN_PREFIX);
}
