import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadHostedTools } from "@/lib/mcp/hosted-manage";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const GET = appRoute({ permission: MANAGER, platformOnly: true, params: idParamsSchema }, ({ params }) =>
  loadHostedTools({ serverId: params.id }),
);
