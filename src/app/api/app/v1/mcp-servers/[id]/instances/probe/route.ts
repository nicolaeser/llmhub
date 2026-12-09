import { appRoute } from "@/lib/app-api/http";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { testMcpInstance } from "@/lib/mcp/instances";
import { mcpInstanceProbeBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: MCP_INSTALLER, params: idParamsSchema, body: mcpInstanceProbeBodySchema },
  ({ params, body }) => testMcpInstance({ ...body, serverId: params.id }),
);
