import { appRoute } from "@/lib/app-api/http";
import { appCreateMcpInstance, appMcpInstances } from "@/lib/app-api/mcp-instances";
import { MCP_INSTALLER, MCP_INSTANCE_READER } from "@/lib/app-api/permission-rules";
import { mcpInstanceCreateBodySchema, mcpInstanceListQuerySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: MCP_INSTANCE_READER, params: idParamsSchema, query: mcpInstanceListQuerySchema },
  ({ params, query }) => appMcpInstances({ serverId: params.id, ...query }),
);

export const POST = appRoute(
  { permission: MCP_INSTALLER, params: idParamsSchema, body: mcpInstanceCreateBodySchema },
  ({ params, body }) => appCreateMcpInstance({ ...body, serverId: params.id }),
);
