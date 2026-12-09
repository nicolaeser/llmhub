import { kbScope, mcpEndpointRoutes } from "@/lib/mcp/endpoint-routes";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const routes = mcpEndpointRoutes(kbScope);

export const POST = routes.POST;
export const GET = routes.GET;
export const DELETE = routes.DELETE;
