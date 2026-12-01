import {
  OAUTH_PATHS,
  OAUTH_SCOPES,
  appBase,
  issuer,
  oauthUrl,
  resourceUrl,
} from "@/lib/oauth/config";
import type { OAuthResource, OAuthServerSettings } from "@/types/oauth";

export function authorizationServerMetadata(settings: OAuthServerSettings, base?: string) {
  return {
    issuer: issuer(base),
    authorization_endpoint: oauthUrl(OAUTH_PATHS.authorize, base),
    token_endpoint: oauthUrl(OAUTH_PATHS.exchange, base),
    ...(settings.registration ? { registration_endpoint: oauthUrl(OAUTH_PATHS.register, base) } : {}),
    revocation_endpoint: oauthUrl(OAUTH_PATHS.revoke, base),
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${appBase(base)}/developer?tab=connect&mode=mcp`,
  };
}

export function protectedResourceMetadata(resource: OAuthResource, base?: string) {
  return {
    resource: resourceUrl(resource, base),
    authorization_servers: [issuer(base)],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: resource === "hub" ? "LLM Hub MCP" : "LLM Hub integrations MCP",
    resource_documentation: `${appBase(base)}/developer?tab=connect&mode=mcp`,
  };
}
