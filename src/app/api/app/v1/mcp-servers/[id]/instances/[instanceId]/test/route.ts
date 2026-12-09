import { appRoute } from "@/lib/app-api/http";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { testMcpInstance } from "@/lib/mcp/instances";
import { instanceParamsSchema, mcpInstanceTestBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: MCP_INSTALLER, params: instanceParamsSchema, body: mcpInstanceTestBodySchema },
  ({ params, body }) => testMcpInstance({ ...body, serverId: params.id, instanceId: params.instanceId }),
);
