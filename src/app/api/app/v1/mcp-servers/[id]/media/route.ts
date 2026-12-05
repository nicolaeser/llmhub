import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { updateMediaMcpServer } from "@/lib/mcp/servers";
import { mediaServerBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const PATCH = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: mediaServerBodySchema },
  ({ params, body }) => updateMediaMcpServer({ ...body, id: params.id }),
);
