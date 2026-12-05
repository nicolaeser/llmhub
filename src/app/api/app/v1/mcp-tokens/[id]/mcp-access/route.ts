import { appRoute } from "@/lib/app-api/http";
import { MCP_RULES_MANAGER } from "@/lib/app-api/permission-rules";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import {
  mcpTokenAccessBodySchema,
  mcpTokenParamsSchema,
} from "@/schemas/app/mcp-tokens";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: MCP_RULES_MANAGER, params: mcpTokenParamsSchema },
  ({ params }) => loadKeyMcpAccess(params.id),
);

export const PUT = appRoute(
  {
    permission: MCP_RULES_MANAGER,
    params: mcpTokenParamsSchema,
    body: mcpTokenAccessBodySchema,
  },
  ({ params, body }) =>
    saveKeyMcpAccess({ keyId: params.id, servers: body.servers }),
);
