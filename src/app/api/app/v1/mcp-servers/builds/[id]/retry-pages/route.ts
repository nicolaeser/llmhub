import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { retryMcpBuildPages } from "@/lib/mcp/docs-build";
import { emptyBodySchema } from "@/schemas/app/auth";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: emptyBodySchema },
  ({ params }) => retryMcpBuildPages({ id: params.id }),
);
