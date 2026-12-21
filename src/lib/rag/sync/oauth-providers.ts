import type { ConnectionAuthMode, ConnectionProvider } from "@/types/knowledge";

export type OAuthKind = "google" | "microsoft" | "atlassian" | "notion" | "github" | "gitlab";

export type ClientAuthStyle = "body" | "basic";

export type RevocationSpec = {
  url: (config: Record<string, unknown>) => string;
  method: "POST" | "DELETE";
  body: "form" | "json";
  tokenField: "token" | "access_token";
  prefer: "refresh" | "access";
  clientAuth: "none" | "body" | "basic";
  typeHint: boolean;
};

export type OAuthDescriptor = {
  kind: OAuthKind;
  authorizeUrl: (config: Record<string, unknown>) => string;
  tokenUrl: (config: Record<string, unknown>) => string;
  selfHosted: boolean;
  defaultScopes: readonly string[];
  requiredScopes: readonly string[];
  scopes: boolean;
  scopeSeparator: " " | ",";
  pkce: boolean;
  clientAuth: ClientAuthStyle;
  tokenBody: "form" | "json";
  authorizeParams: (config: Record<string, unknown>) => Record<string, string>;
  scopeOnToken: boolean;
  redirectOnRefresh: boolean;
  refreshRequired: boolean;
  revocation: RevocationSpec | null;
  accountField: string;
  resources: "atlassian_sites" | null;
};

export const ATLASSIAN_RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources";
export const ATLASSIAN_API = "https://api.atlassian.com/ex/confluence";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const MICROSOFT_APP_SCOPES = ["https://graph.microsoft.com/.default"] as const;
export const NOTION_OAUTH_BASE = "https://api.notion.com/v1/oauth";
export const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
export const CLOUD_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function tenantSegment(config: Record<string, unknown>): string {
  const tenant = text(config.tenantId);
  if (!TENANT_PATTERN.test(tenant)) throw new Error("CONNECTION_URL_BLOCKED");
  return encodeURIComponent(tenant);
}

export function instanceBase(config: Record<string, unknown>, fallback: string): string {
  const base = text(config.baseUrl)
    .replace(/\/+$/, "")
    .replace(/\/api\/v[34]$/, "");
  return base || fallback;
}

function githubWeb(config: Record<string, unknown>): string {
  return instanceBase(config, "https://github.com");
}

function githubApi(config: Record<string, unknown>): string {
  const web = instanceBase(config, "");
  return web ? `${web}/api/v3` : "https://api.github.com";
}

function gitlabWeb(config: Record<string, unknown>): string {
  return instanceBase(config, "https://gitlab.com");
}

const noParams = () => ({});

export const OAUTH_DESCRIPTORS: Record<OAuthKind, OAuthDescriptor> = {
  google: {
    kind: "google",
    authorizeUrl: () => "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: () => GOOGLE_TOKEN_URL,
    selfHosted: false,
    defaultScopes: ["https://www.googleapis.com/auth/drive.readonly"],
    requiredScopes: [],
    scopes: true,
    scopeSeparator: " ",
    pkce: true,
    clientAuth: "body",
    tokenBody: "form",
    authorizeParams: () => ({ access_type: "offline", prompt: "consent", include_granted_scopes: "true" }),
    scopeOnToken: false,
    redirectOnRefresh: false,
    refreshRequired: true,
    revocation: {
      url: () => "https://oauth2.googleapis.com/revoke",
      method: "POST",
      body: "form",
      tokenField: "token",
      prefer: "refresh",
      clientAuth: "none",
      typeHint: false,
    },
    accountField: "",
    resources: null,
  },
  microsoft: {
    kind: "microsoft",
    authorizeUrl: (config) => `https://login.microsoftonline.com/${tenantSegment(config)}/oauth2/v2.0/authorize`,
    tokenUrl: (config) => `https://login.microsoftonline.com/${tenantSegment(config)}/oauth2/v2.0/token`,
    selfHosted: false,
    defaultScopes: ["User.Read", "Files.Read.All", "Sites.Read.All"],
    requiredScopes: ["offline_access"],
    scopes: true,
    scopeSeparator: " ",
    pkce: true,
    clientAuth: "body",
    tokenBody: "form",
    authorizeParams: () => ({ response_mode: "query", prompt: "select_account" }),
    scopeOnToken: true,
    redirectOnRefresh: false,
    refreshRequired: true,
    revocation: null,
    accountField: "",
    resources: null,
  },
  atlassian: {
    kind: "atlassian",
    authorizeUrl: () => "https://auth.atlassian.com/authorize",
    tokenUrl: () => "https://auth.atlassian.com/oauth/token",
    selfHosted: false,
    defaultScopes: ["read:confluence-content.all", "read:confluence-content.summary", "read:confluence-space.summary", "read:confluence-user"],
    requiredScopes: ["offline_access"],
    scopes: true,
    scopeSeparator: " ",
    pkce: false,
    clientAuth: "body",
    tokenBody: "json",
    authorizeParams: () => ({ audience: "api.atlassian.com", prompt: "consent" }),
    scopeOnToken: false,
    redirectOnRefresh: false,
    refreshRequired: true,
    revocation: null,
    accountField: "",
    resources: "atlassian_sites",
  },
  notion: {
    kind: "notion",
    authorizeUrl: () => `${NOTION_OAUTH_BASE}/authorize`,
    tokenUrl: () => `${NOTION_OAUTH_BASE}/token`,
    selfHosted: false,
    defaultScopes: [],
    requiredScopes: [],
    scopes: false,
    scopeSeparator: " ",
    pkce: false,
    clientAuth: "basic",
    tokenBody: "json",
    authorizeParams: () => ({ owner: "user" }),
    scopeOnToken: false,
    redirectOnRefresh: false,
    refreshRequired: false,
    revocation: {
      url: () => `${NOTION_OAUTH_BASE}/revoke`,
      method: "POST",
      body: "json",
      tokenField: "token",
      prefer: "access",
      clientAuth: "basic",
      typeHint: false,
    },
    accountField: "workspace_name",
    resources: null,
  },
  github: {
    kind: "github",
    authorizeUrl: (config) => `${githubWeb(config)}/login/oauth/authorize`,
    tokenUrl: (config) => `${githubWeb(config)}/login/oauth/access_token`,
    selfHosted: true,
    defaultScopes: ["repo", "read:user"],
    requiredScopes: [],
    scopes: true,
    scopeSeparator: " ",
    pkce: true,
    clientAuth: "body",
    tokenBody: "form",
    authorizeParams: () => ({ allow_signup: "false" }),
    scopeOnToken: false,
    redirectOnRefresh: false,
    refreshRequired: false,
    revocation: {
      url: (config) => `${githubApi(config)}/applications/${encodeURIComponent(text(config.clientId))}/grant`,
      method: "DELETE",
      body: "json",
      tokenField: "access_token",
      prefer: "access",
      clientAuth: "basic",
      typeHint: false,
    },
    accountField: "",
    resources: null,
  },
  gitlab: {
    kind: "gitlab",
    authorizeUrl: (config) => `${gitlabWeb(config)}/oauth/authorize`,
    tokenUrl: (config) => `${gitlabWeb(config)}/oauth/token`,
    selfHosted: true,
    defaultScopes: ["read_api"],
    requiredScopes: [],
    scopes: true,
    scopeSeparator: " ",
    pkce: true,
    clientAuth: "body",
    tokenBody: "form",
    authorizeParams: noParams,
    scopeOnToken: false,
    redirectOnRefresh: true,
    refreshRequired: true,
    revocation: {
      url: (config) => `${gitlabWeb(config)}/oauth/revoke`,
      method: "POST",
      body: "form",
      tokenField: "token",
      prefer: "refresh",
      clientAuth: "body",
      typeHint: true,
    },
    accountField: "",
    resources: null,
  },
};

export function oauthKindOf(provider: ConnectionProvider, config: Record<string, unknown>): OAuthKind | null {
  switch (provider) {
    case "google_drive":
      return "google";
    case "onedrive":
      return "microsoft";
    case "confluence":
      return "atlassian";
    case "notion":
      return "notion";
    case "git":
      return text(config.flavor) === "gitlab" ? "gitlab" : "github";
    default:
      return null;
  }
}

export function descriptorFor(provider: ConnectionProvider, config: Record<string, unknown>): OAuthDescriptor | null {
  const kind = oauthKindOf(provider, config);
  return kind ? OAUTH_DESCRIPTORS[kind] : null;
}

export function githubAppTokens(config: Record<string, unknown>): boolean {
  return text(config.appType) === "github_app";
}

export function scopesConfigurable(provider: ConnectionProvider, mode: ConnectionAuthMode, config: Record<string, unknown>): boolean {
  if (mode === "static" || mode === "app_secret" || mode === "app_certificate") return false;
  if (provider === "git" && githubAppTokens(config) && oauthKindOf(provider, config) === "github") return false;
  if (mode === "service_account") return true;
  return descriptorFor(provider, config)?.scopes ?? false;
}

export function defaultScopesFor(provider: ConnectionProvider, mode: ConnectionAuthMode, config: Record<string, unknown>): readonly string[] {
  if (mode === "app_secret" || mode === "app_certificate") return MICROSOFT_APP_SCOPES;
  if (!scopesConfigurable(provider, mode, config)) return [];
  return descriptorFor(provider, config)?.defaultScopes ?? [];
}

export function configuredScopes(config: Record<string, unknown>): string[] {
  return Array.isArray(config.scopes) ? config.scopes.filter((scope): scope is string => typeof scope === "string" && scope.length > 0) : [];
}

export function requestedScopes(provider: ConnectionProvider, mode: ConnectionAuthMode, config: Record<string, unknown>): string[] {
  if (mode === "app_secret" || mode === "app_certificate") return [...MICROSOFT_APP_SCOPES];
  if (!scopesConfigurable(provider, mode, config)) return [];
  const chosen = configuredScopes(config);
  const base = chosen.length ? chosen : [...defaultScopesFor(provider, mode, config)];
  const required = mode === "oauth" ? (descriptorFor(provider, config)?.requiredScopes ?? []) : [];
  return [...new Set([...required, ...base])];
}
