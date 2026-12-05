import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveServerTemplate } from "@/lib/mcp/catalog-console";
import { mcpTemplateBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const PUT = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: mcpTemplateBodySchema },
  ({ params, body }) => saveServerTemplate({ id: params.id, template: body.template }),
);
