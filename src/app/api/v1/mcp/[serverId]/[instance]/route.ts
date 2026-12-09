import { mcpEndpointRoutes, serverScope } from "@/lib/mcp/endpoint-routes";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const routes = mcpEndpointRoutes(serverScope);

export const POST = routes.POST;
export const GET = routes.GET;
export const DELETE = routes.DELETE;
