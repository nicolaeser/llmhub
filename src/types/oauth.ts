import type {
  McpAccessLevel,
  McpEndpointScope,
  McpGrantableKnowledgeBase,
  McpGrantLevel,
  McpReadiness,
  McpServerKind,
  McpTokenKnowledgeBase,
  McpTokenTarget,
  SystemPermissionChoice,
} from "@/types/mcp";

export type OAuthClientSource = "registered" | "metadata";

export type OAuthTokenAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export type OAuthClientRecord = {
  id: string;
  source: OAuthClientSource;
  name: string;
  uri: string;
  logoUri: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenAuthMethod: OAuthTokenAuthMethod;
  secretHash: string;
};

export type OAuthClientMetadataInput = {
  redirect_uris?: unknown;
  client_name?: unknown;
  client_uri?: unknown;
  logo_uri?: unknown;
  grant_types?: unknown;
  response_types?: unknown;
  token_endpoint_auth_method?: unknown;
  scope?: unknown;
  software_id?: unknown;
  software_version?: unknown;
};

export type OAuthClientMetadata = {
  name: string;
  uri: string;
  logoUri: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenAuthMethod: OAuthTokenAuthMethod;
};

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "invalid_scope"
  | "invalid_target"
  | "access_denied"
  | "server_error"
  | "temporarily_unavailable"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "unsupported_token_type";

export type OAuthAuthorizeOutcome =
  | { kind: "consent"; requestId: string }
  | { kind: "redirect"; location: string }
  | { kind: "error"; reason: OAuthPageError };

export type OAuthPageError =
  | "client_unknown"
  | "client_metadata"
  | "redirect_uri"
  | "request_invalid"
  | "request_expired"
  | "resource_missing"
  | "rate_limited";

export type OAuthTokenSet = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export type OAuthServerOption = {
  id: string;
  name: string;
  description: string;
  kind: McpServerKind;
  maxAccess: McpAccessLevel;
  usefulFrom: McpAccessLevel;
  toolCount: number;
  toolsAt: Record<McpGrantLevel, number>;
};

export type OAuthLifetime = 1 | 7 | 30 | 90 | 365;

export type OAuthConsentView = {
  requestId: string;
  client: {
    name: string;
    clientId: string;
    uri: string;
    logo: string;
    redirectHost: string;
    redirectScheme: string;
    loopback: boolean;
    verified: boolean;
  };
  endpoint: McpEndpointScope;
  resource: string;
  account: { name: string; email: string };
  canIssue: boolean;
  access: OAuthConsentAccess;
  systemChoices: SystemPermissionChoice[];
  lifetimes: readonly OAuthLifetime[];
  defaultLifetime: OAuthLifetime;
};

export type OAuthConsentAccess = {
  server: OAuthServerOption | null;
  readiness: McpReadiness | null;
  knowledgeBases: McpGrantableKnowledgeBase[];
  locked: boolean;
};

export type OAuthConsentResult = { redirect: string };

export type OAuthGrantView = {
  id: string;
  clientName: string;
  clientId: string;
  clientVerified: boolean;
  userName: string;
  own: boolean;
  targetKind: McpTokenTarget["kind"];
  targetName: string;
  company: string;
  endpoint: McpEndpointScope | null;
  servers: { id: string; name: string; access: string }[];
  knowledgeBases: McpTokenKnowledgeBase[];
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
};

export type OAuthGrantList = {
  grants: OAuthGrantView[];
  canManageOthers: boolean;
};
