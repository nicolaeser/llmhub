import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createKnowledgeMcpServer } from "@/lib/mcp/servers";
import { knowledgeServerBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute({ permission: MANAGER, platformOnly: true, body: knowledgeServerBodySchema }, ({ body }) =>
  createKnowledgeMcpServer(body),
);
