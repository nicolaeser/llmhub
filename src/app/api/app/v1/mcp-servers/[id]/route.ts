import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteMcpServer, updateMcpServer } from "@/lib/mcp/servers";
import { mcpServerBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const PATCH = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: mcpServerBodySchema },
  ({ params, body }) => updateMcpServer({ ...body, id: params.id }),
);

export const DELETE = appRoute({ permission: MANAGER, platformOnly: true, params: idParamsSchema }, ({ params }) =>
  deleteMcpServer(params.id),
);
