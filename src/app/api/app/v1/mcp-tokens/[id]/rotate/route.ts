import { appRoute } from "@/lib/app-api/http";
import { MCP_TOKEN_ISSUER } from "@/lib/app-api/permission-rules";
import { rotateMcpToken } from "@/lib/mcp/access-tokens";
import { emptyBodySchema } from "@/schemas/app/auth";
import { mcpTokenParamsSchema } from "@/schemas/app/mcp-tokens";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: MCP_TOKEN_ISSUER,
    params: mcpTokenParamsSchema,
    body: emptyBodySchema,
  },
  ({ params }) => rotateMcpToken(params.id),
);
