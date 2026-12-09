import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadMcpBuild } from "@/lib/mcp/docs-build";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const GET = appRoute({ permission: MANAGER, platformOnly: true, params: idParamsSchema }, ({ params }) =>
  loadMcpBuild({ id: params.id }),
);
