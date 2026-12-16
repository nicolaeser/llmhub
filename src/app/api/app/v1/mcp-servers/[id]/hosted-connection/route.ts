import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { updateHostedConnection } from "@/lib/mcp/hosted-manage";
import { idParamsSchema } from "@/schemas/app/strict";
import { mcpHostedConnectionOptionsSchema } from "@/schemas/mcp-verify";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const PUT = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: mcpHostedConnectionOptionsSchema },
  ({ params, body }) => updateHostedConnection({ ...body, serverId: params.id }),
);
