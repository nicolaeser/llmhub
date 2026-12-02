import { mcpDiscoveryRoutes } from "@/lib/mcp/endpoint-routes";

export const dynamic = "force-dynamic";

const routes = mcpDiscoveryRoutes();

export const POST = routes.POST;
export const GET = routes.GET;
