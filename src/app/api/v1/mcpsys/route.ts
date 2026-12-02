import { mcpEndpointRoutes, systemScope } from "@/lib/mcp/endpoint-routes";
import { systemMcpTools } from "@/lib/mcp/system/endpoint";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const routes = mcpEndpointRoutes(systemScope, systemMcpTools);

export const POST = routes.POST;
export const GET = routes.GET;
export const DELETE = routes.DELETE;
