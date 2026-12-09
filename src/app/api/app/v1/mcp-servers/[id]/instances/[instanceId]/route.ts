import { appRoute } from "@/lib/app-api/http";
import { appUpdateMcpInstance } from "@/lib/app-api/mcp-instances";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { deleteMcpInstance } from "@/lib/mcp/instances";
import { instanceParamsSchema, mcpInstanceUpdateBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: MCP_INSTALLER, params: instanceParamsSchema, body: mcpInstanceUpdateBodySchema },
  ({ params, body }) => appUpdateMcpInstance({ ...body, serverId: params.id, instanceId: params.instanceId }),
);

export const DELETE = appRoute({ permission: MCP_INSTALLER, params: instanceParamsSchema }, ({ params }) =>
  deleteMcpInstance({ serverId: params.id, instanceId: params.instanceId }),
);
