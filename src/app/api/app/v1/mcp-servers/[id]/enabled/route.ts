import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setMcpServerEnabled } from "@/lib/mcp/servers";
import { mcpEnabledSchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const PUT = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: mcpEnabledSchema },
  ({ params, body }) => setMcpServerEnabled({ id: params.id, enabled: body.enabled }),
);
