import { appRoute } from "@/lib/app-api/http";
import { MCP_RULES_MANAGER } from "@/lib/app-api/permission-rules";
import { loadKeyMcpAccess, saveKeyMcpAccess } from "@/lib/mcp/key-access";
import { appKeyMcpAccessSchema, keyParamsSchema } from "@/schemas/app/keys";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: MCP_RULES_MANAGER, params: keyParamsSchema }, ({ params }) =>
  loadKeyMcpAccess(params.id),
);

export const PUT = appRoute(
  { permission: MCP_RULES_MANAGER, params: keyParamsSchema, body: appKeyMcpAccessSchema },
  ({ params, body }) => saveKeyMcpAccess({ keyId: params.id, servers: body.servers }),
);
