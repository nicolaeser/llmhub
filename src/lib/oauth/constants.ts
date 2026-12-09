import type { OAuthLifetime } from "@/types/oauth";

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const OAUTH_REVOKE_PATH = "/oauth/revoke";
export const OAUTH_CONSENT_PATH = "/account/authorize";

export const PROTECTED_RESOURCE_WELL_KNOWN = "/.well-known/oauth-protected-resource";

export const ACCESS_TOKEN_PREFIX = "lho_at_";
export const REFRESH_TOKEN_PREFIX = "lho_rt_";
export const AUTHORIZATION_CODE_PREFIX = "lho_ac_";
export const CLIENT_SECRET_PREFIX = "lho_cs_";
export const REGISTERED_CLIENT_PREFIX = "lho_client_";

export const MCP_SCOPE = "mcp";
export const SUPPORTED_SCOPES = [MCP_SCOPE] as const;

export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
export const AUTHORIZATION_CODE_TTL_MS = 60 * 1000;
export const AUTHORIZATION_REQUEST_TTL_MS = 10 * 60 * 1000;
export const USED_CODE_RETENTION_MS = 10 * 60 * 1000;
export const GRANT_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export const OAUTH_LIFETIMES: readonly OAuthLifetime[] = [1, 7, 30, 90, 365];
export const DEFAULT_OAUTH_LIFETIME: OAuthLifetime = 90;

export const CLIENT_METADATA_MAX_BYTES = 5 * 1024;
export const CLIENT_METADATA_TIMEOUT_MS = 5_000;
export const CLIENT_METADATA_MIN_CACHE_MS = 5 * 60 * 1000;
export const CLIENT_METADATA_MAX_CACHE_MS = 24 * 60 * 60 * 1000;
export const CLIENT_METADATA_DEFAULT_CACHE_MS = 60 * 60 * 1000;
export const CLIENT_METADATA_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
export const CLIENT_METADATA_FETCH_LIMIT = { perClient: 10, overall: 60, windowMs: 10 * 60 * 1000 } as const;

export const MAX_REDIRECT_URIS = 10;
export const MAX_URI_LENGTH = 2048;
export const MAX_CLIENT_NAME = 120;
export const MAX_STATE_LENGTH = 1024;
export const MAX_REQUEST_BYTES = 16 * 1024;

export const UNUSED_CLIENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const NEVER_USED_CLIENT_RETENTION_MS = 60 * 60 * 1000;

export const REGISTER_LIMIT = { perClient: 20, windowMs: 60 * 60 * 1000, neverUsed: 1000 } as const;
export const TOKEN_LIMIT = { perClient: 120, windowMs: 60 * 1000 } as const;
export const AUTHORIZE_LIMIT = { perClient: 60, windowMs: 60 * 1000 } as const;
