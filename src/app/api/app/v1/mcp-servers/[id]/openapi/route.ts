import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { exportHostedOpenApi, openApiFileResponse } from "@/lib/mcp/hosted-manage";
import { idParamsSchema } from "@/schemas/app/strict";
import { openApiExportQuerySchema } from "@/schemas/mcp-verify";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const GET = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, query: openApiExportQuerySchema },
  async ({ params, query }) => openApiFileResponse(await exportHostedOpenApi({ serverId: params.id }, query.format)),
);
