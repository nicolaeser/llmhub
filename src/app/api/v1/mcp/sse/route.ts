import { acceptsEventStream, methodNotAllowed } from "@/lib/mcp/endpoint";
import { mcpSseOwner, openMcpSseStream } from "@/lib/mcp/endpoint-sse";
import { gateMcpRequest, mcpRoute } from "@/lib/oauth/mcp-gate";

export const dynamic = "force-dynamic";

export const GET = mcpRoute("hub", async (req) => {
  const principal = await gateMcpRequest(req, "hub");
  if (!acceptsEventStream(req)) return methodNotAllowed();
  return openMcpSseStream(mcpSseOwner(principal), req.signal);
});
