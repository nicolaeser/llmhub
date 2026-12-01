import { acceptsEventStream, methodNotAllowed, serveMcpPost } from "@/lib/mcp/endpoint";
import { mcpSseOwner, openMcpSseStream } from "@/lib/mcp/endpoint-sse";
import { hubMcpTools } from "@/lib/mcp/hub";
import { gateMcpRequest, mcpRoute } from "@/lib/oauth/mcp-gate";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = mcpRoute("hub", async (req) => {
  const principal = await gateMcpRequest(req, "hub");
  return serveMcpPost(req, hubMcpTools(principal));
});

export const GET = mcpRoute("hub", async (req) => {
  const principal = await gateMcpRequest(req, "hub");
  const streamableClient = req.headers.has("mcp-protocol-version") || req.headers.has("mcp-session-id");
  if (streamableClient || !acceptsEventStream(req)) return methodNotAllowed();
  return openMcpSseStream(mcpSseOwner(principal), req.signal);
});
