import { appRoute } from "@/lib/app-api/http";
import { MCP_RULES_MANAGER } from "@/lib/app-api/permission-rules";
import { saveMcpAssignments } from "@/lib/mcp/servers";
import { mcpAssignmentsBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: MCP_RULES_MANAGER,
    params: idParamsSchema,
    body: mcpAssignmentsBodySchema,
  },
  ({ params, body }) => saveMcpAssignments({ ...body, serverId: params.id }),
);
