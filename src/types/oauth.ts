export type OAuthScope = "mcp:read" | "mcp:write";

export type OAuthResource = "hub" | "integrations";

export type OAuthClientKind = "dynamic" | "metadata";

export type OAuthClientRecord = {
  id: string;
  kind: OAuthClientKind;
  name: string;
  uri: string;
  logoUri: string;
  redirectUris: string[];
  host: string;
  revoked: boolean;
};

export type OAuthServerSettings = {
  enabled: boolean;
  registration: boolean;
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
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "temporarily_unavailable"
  | "slow_down";

export type OAuthPrincipal = {
  clientId: string;
  grantId: string;
  scopes: OAuthScope[];
};

export type AuthorizeOutcome =
  | { kind: "page"; error: OAuthErrorCode; detail: string }
  | { kind: "redirect"; url: string };

export type ConsentKeyOption = {
  id: string;
  alias: string;
  prefix: string;
  company: string;
};

export type ConsentView = {
  request: string;
  client: {
    name: string;
    kind: OAuthClientKind;
    host: string;
    uri: string;
    redirectHost: string;
    loopback: boolean;
  };
  resource: OAuthResource;
  resourceUrl: string;
  scopes: OAuthScope[];
  keys: ConsentKeyOption[];
  canCreateKey: boolean;
  account: { username: string; email: string };
};

export type ConsentDecision = { redirect: string };

export type OAuthGrantView = {
  id: string;
  client: { id: string; name: string; host: string; kind: OAuthClientKind };
  key: { id: string; alias: string; prefix: string };
  user: { id: string; username: string } | null;
  resource: OAuthResource | null;
  scopes: OAuthScope[];
  createdAt: string;
  lastUsedAt: string | null;
};

export type OAuthClientView = {
  id: string;
  name: string;
  host: string;
  kind: OAuthClientKind;
  redirectUris: string[];
  grants: number;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
};

export type OAuthAdminView = {
  platform: boolean;
  canManage: boolean;
  settings: OAuthServerSettings;
  companies: { id: string; alias: string; enabled: boolean }[];
  clients: OAuthClientView[];
  grants: OAuthGrantView[];
  discovery: { issuer: string; resources: { resource: OAuthResource; url: string }[] };
};
