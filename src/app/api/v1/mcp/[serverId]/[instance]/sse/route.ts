import { mcpSseRoutes, serverScope } from "@/lib/mcp/endpoint-routes";

export const dynamic = "force-dynamic";

export const GET = mcpSseRoutes(serverScope).GET;
