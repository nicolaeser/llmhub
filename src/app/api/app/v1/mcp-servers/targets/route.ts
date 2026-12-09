import { appRoute } from "@/lib/app-api/http";
import { MCP_SERVER_RULES_EDITOR } from "@/lib/app-api/permission-rules";
import { loadMcpTargets } from "@/lib/mcp/servers";
import { mcpTargetsQuerySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: MCP_SERVER_RULES_EDITOR, query: mcpTargetsQuerySchema }, ({ query }) => loadMcpTargets(query));
