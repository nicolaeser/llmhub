import { PERMISSIONS } from "@/lib/auth/permissions";
import type { AppPermissionAnyOf } from "@/types/app-api";

export const MCP_RULES_MANAGER: AppPermissionAnyOf = {
  anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE],
  companyAnyOf: [PERMISSIONS.MCP_INSTALL],
};

export const MCP_INSTALLER: AppPermissionAnyOf = {
  anyOf: [PERMISSIONS.MCP_INSTALL],
  platformAnyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE],
};

export const MCP_TOKEN_ISSUER: AppPermissionAnyOf = {
  anyOf: [PERMISSIONS.KEYS_MANAGE, PERMISSIONS.MCP_CONNECT],
};

export const MCP_TOKEN_READER: AppPermissionAnyOf = {
  anyOf: [
    PERMISSIONS.KEYS_READ,
    PERMISSIONS.KEYS_MANAGE,
    PERMISSIONS.MCP_CONNECT,
  ],
};
