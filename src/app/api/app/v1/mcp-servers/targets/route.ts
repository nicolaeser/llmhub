import { appRoute } from "@/lib/app-api/http";
import { MCP_RULES_MANAGER } from "@/lib/app-api/permission-rules";
import { loadMcpTargets } from "@/lib/mcp/servers";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: MCP_RULES_MANAGER }, () => loadMcpTargets());
