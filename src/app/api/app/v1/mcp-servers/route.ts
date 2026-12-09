import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createMcpServer, loadMcpServerList } from "@/lib/mcp/servers";
import { mcpServerBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const GET = appRoute({ permission: { anyOf: [PERMISSIONS.MCP_READ] } }, () =>
  loadMcpServerList(),
);

export const POST = appRoute({ permission: MANAGER, platformOnly: true, body: mcpServerBodySchema }, ({ body }) =>
  createMcpServer(body),
);
