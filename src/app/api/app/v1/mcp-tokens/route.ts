import { appRoute } from "@/lib/app-api/http";
import {
  MCP_TOKEN_ISSUER,
  MCP_TOKEN_READER,
} from "@/lib/app-api/permission-rules";
import { createMcpToken, loadMcpTokensPage } from "@/lib/mcp/access-tokens";
import { mcpTokenCreateBodySchema } from "@/schemas/app/mcp-tokens";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: MCP_TOKEN_READER }, () =>
  loadMcpTokensPage(),
);

export const POST = appRoute(
  { permission: MCP_TOKEN_ISSUER, body: mcpTokenCreateBodySchema },
  ({ body }) => createMcpToken(body),
);
