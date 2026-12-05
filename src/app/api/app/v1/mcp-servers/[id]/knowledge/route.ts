import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { updateKnowledgeMcpServer } from "@/lib/mcp/servers";
import { knowledgeServerBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const PATCH = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: knowledgeServerBodySchema },
  ({ params, body }) => updateKnowledgeMcpServer({ ...body, id: params.id }),
);
