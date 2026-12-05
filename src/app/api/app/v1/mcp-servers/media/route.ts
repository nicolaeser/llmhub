import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createMediaMcpServer } from "@/lib/mcp/servers";
import { mediaServerBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute({ permission: MANAGER, platformOnly: true, body: mediaServerBodySchema }, ({ body }) =>
  createMediaMcpServer(body),
);
