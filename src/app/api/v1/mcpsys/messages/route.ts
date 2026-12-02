import { mcpMessagesRoutes, systemScope } from "@/lib/mcp/endpoint-routes";
import { systemMcpTools } from "@/lib/mcp/system/endpoint";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = mcpMessagesRoutes(systemScope, systemMcpTools).POST;
