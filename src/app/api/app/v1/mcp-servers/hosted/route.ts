import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createHostedMcpServer } from "@/lib/mcp/servers";
import { hostedServerBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute({ permission: MANAGER, platformOnly: true, body: hostedServerBodySchema }, ({ body }) =>
  createHostedMcpServer(body),
);
