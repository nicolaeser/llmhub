import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { verifyHostedServer } from "@/lib/mcp/hosted-manage";
import { idParamsSchema } from "@/schemas/app/strict";
import { mcpVerifyOptionsSchema } from "@/schemas/mcp-verify";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: mcpVerifyOptionsSchema },
  ({ params, body }) => verifyHostedServer({ ...body, serverId: params.id }),
);
