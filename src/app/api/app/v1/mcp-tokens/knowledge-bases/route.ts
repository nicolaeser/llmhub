import { appRoute } from "@/lib/app-api/http";
import { MCP_TOKEN_ISSUER } from "@/lib/app-api/permission-rules";
import { loadMcpTokenKnowledgeBases } from "@/lib/mcp/access-tokens";
import {
  mcpTokenTargetQuerySchema,
  tokenTarget,
} from "@/schemas/app/mcp-tokens";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: MCP_TOKEN_ISSUER, query: mcpTokenTargetQuerySchema },
  ({ query }) => loadMcpTokenKnowledgeBases(tokenTarget(query)),
);
