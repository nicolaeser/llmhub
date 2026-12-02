import { kbScope, mcpSseRoutes } from "@/lib/mcp/endpoint-routes";

export const dynamic = "force-dynamic";

export const GET = mcpSseRoutes(kbScope).GET;
