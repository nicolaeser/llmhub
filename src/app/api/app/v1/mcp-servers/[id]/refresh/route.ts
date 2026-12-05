import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { refreshMcpServer } from "@/lib/mcp/server-probe";
import { emptyBodySchema } from "@/schemas/app/auth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: emptyBodySchema },
  ({ params }) => refreshMcpServer(params.id),
);
