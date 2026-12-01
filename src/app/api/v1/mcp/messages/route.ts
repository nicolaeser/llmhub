import { mcpSseOwner, postMcpSseMessage } from "@/lib/mcp/endpoint-sse";
import { hubMcpTools } from "@/lib/mcp/hub";
import { gateMcpRequest, mcpRoute } from "@/lib/oauth/mcp-gate";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = mcpRoute("hub", async (req) => {
  const principal = await gateMcpRequest(req, "hub");
  return postMcpSseMessage(req, mcpSseOwner(principal), hubMcpTools(principal));
});
