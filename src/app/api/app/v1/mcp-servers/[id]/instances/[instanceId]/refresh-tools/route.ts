import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { refreshToolsFromInstance } from "@/lib/mcp/server-probe";
import { emptyBodySchema } from "@/schemas/app/auth";
import { instanceParamsSchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute(
  { permission: MANAGER, platformOnly: true, params: instanceParamsSchema, body: emptyBodySchema },
  ({ params }) => refreshToolsFromInstance({ serverId: params.id, instanceId: params.instanceId }),
);
