import { appRoute } from "@/lib/app-api/http";
import { MCP_SERVER_RULES_EDITOR } from "@/lib/app-api/permission-rules";
import { saveMcpAssignments } from "@/lib/mcp/servers";
import { mcpAssignmentsBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: MCP_SERVER_RULES_EDITOR,
    params: idParamsSchema,
    body: mcpAssignmentsBodySchema,
  },
  ({ params, body }) => saveMcpAssignments({ ...body, serverId: params.id }),
);
