import { kbScope, mcpMessagesRoutes } from "@/lib/mcp/endpoint-routes";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = mcpMessagesRoutes(kbScope).POST;
