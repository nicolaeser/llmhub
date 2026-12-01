import { integrationMcpTools } from "@/lib/integrations/mcp-gateway";
import { serveMcpPost } from "@/lib/mcp/endpoint";
import { gateMcpRequest, mcpRoute } from "@/lib/oauth/mcp-gate";

export const maxDuration = 60;

export const POST = mcpRoute("integrations", async (req) => {
  const principal = await gateMcpRequest(req, "integrations");
  const agent = req.headers.get("x-llmhub-agent")?.trim() ?? "";
  return serveMcpPost(req, integrationMcpTools(principal, agent));
});
