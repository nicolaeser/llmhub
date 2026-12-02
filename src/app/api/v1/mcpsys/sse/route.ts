import { mcpSseRoutes, systemScope } from "@/lib/mcp/endpoint-routes";
import { systemMcpTools } from "@/lib/mcp/system/endpoint";

export const dynamic = "force-dynamic";

export const GET = mcpSseRoutes(systemScope, systemMcpTools).GET;
