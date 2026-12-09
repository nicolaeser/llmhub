import { appRoute } from "@/lib/app-api/http";
import { instanceOAuthHandoff } from "@/lib/app-api/mcp-instances";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { disconnectInstanceOAuth } from "@/lib/mcp/server-oauth";
import { emptyBodySchema } from "@/schemas/app/auth";
import { instanceParamsSchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: MCP_INSTALLER, params: instanceParamsSchema, body: emptyBodySchema },
  ({ params }) => instanceOAuthHandoff({ serverId: params.id, instanceId: params.instanceId }),
);

export const DELETE = appRoute({ permission: MCP_INSTALLER, params: instanceParamsSchema }, ({ params }) =>
  disconnectInstanceOAuth({ serverId: params.id, instanceId: params.instanceId }),
);
