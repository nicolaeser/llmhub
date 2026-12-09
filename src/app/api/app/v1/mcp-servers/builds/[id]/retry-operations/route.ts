import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { retryMcpBuildOperations } from "@/lib/mcp/docs-build";
import { buildRetryBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: buildRetryBodySchema },
  ({ params, body }) => retryMcpBuildOperations({ ...body, id: params.id }),
);
