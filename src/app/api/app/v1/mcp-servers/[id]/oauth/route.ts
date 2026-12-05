import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { disconnectMcpOAuth } from "@/lib/mcp/server-oauth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const DELETE = appRoute({ permission: MANAGER, platformOnly: true, params: idParamsSchema }, ({ params }) =>
  disconnectMcpOAuth(params.id),
);
