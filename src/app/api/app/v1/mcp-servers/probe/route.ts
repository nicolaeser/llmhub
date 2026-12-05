import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { probeMcpServer } from "@/lib/mcp/server-probe";
import { mcpProbeBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute({ permission: MANAGER, platformOnly: true, body: mcpProbeBodySchema }, ({ body }) =>
  probeMcpServer(body),
);
