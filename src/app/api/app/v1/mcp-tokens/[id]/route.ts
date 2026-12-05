import { appRoute } from "@/lib/app-api/http";
import { MCP_TOKEN_ISSUER } from "@/lib/app-api/permission-rules";
import { revokeMcpToken } from "@/lib/mcp/access-tokens";
import { mcpTokenParamsSchema } from "@/schemas/app/mcp-tokens";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: MCP_TOKEN_ISSUER, params: mcpTokenParamsSchema },
  ({ params }) => revokeMcpToken(params.id),
);
