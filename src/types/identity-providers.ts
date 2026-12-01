import type { z } from "zod";
import type { identityProviderSchema, identityProviderUpdateSchema } from "@/schemas/settings";
import type { AppRolesCheck, OidcProviderId, OidcSettings, RoleMapping, RoleOption } from "@/types/auth";

export type ProviderSecretSource = "stored" | "environment" | "missing";

export type ProviderSettings = OidcSettings & {
  id: string;
  slug: string;
  orgId: string | null;
  clientSecret: string;
  secretSource: ProviderSecretSource;
  showOnLogin: boolean;
};

export type IdentityProviderInput = z.infer<typeof identityProviderSchema>;

export type IdentityProviderUpdate = z.infer<typeof identityProviderUpdateSchema>;

export type IdentityProviderView = {
  id: string;
  slug: string;
  name: string;
  preset: OidcProviderId;
  issuer: string;
  clientId: string;
  secretSource: ProviderSecretSource;
  scopes: string;
  groupsClaim: string;
  appRoles: boolean;
  roleMappings: RoleMapping[];
  defaultRoleId: string;
  defaultOrgId: string;
  orgId: string;
  domains: string[];
  showOnLogin: boolean;
  enabled: boolean;
  ssoOnly: boolean;
  ready: boolean;
  scimTokenSet: boolean;
  scimTokenAt: string | null;
  identities: number;
  sessions: number;
  scimGroups: number;
  appRolesCheck: AppRolesCheck | null;
};

export type SignInSettingsView = {
  providers: IdentityProviderView[];
  callbackUrl: string;
  backchannelLogoutUrl: string;
  scimUrl: string;
  envSecretSet: boolean;
  legacyScimToken: boolean;
  roles: RoleOption[];
  orgs: { id: string; alias: string }[];
  canManage: boolean;
  canManageScim: boolean;
};

export type SsoProviderOption = { slug: string; name: string };

export type ScimScope = {
  providerId: string | null;
  orgId: string | null;
  settings: ProviderSettings | null;
};

export type ScimTokenIssued = { scimToken: string; view: SignInSettingsView };
