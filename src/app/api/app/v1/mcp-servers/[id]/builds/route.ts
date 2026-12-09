import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { reuseMcpBuildDocs } from "@/lib/mcp/docs-build";
import { buildReuseBodySchema } from "@/schemas/app/mcp";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const POST = appRoute(
  { permission: MANAGER, platformOnly: true, params: idParamsSchema, body: buildReuseBodySchema },
  ({ params, body }) => reuseMcpBuildDocs({ ...body, serverId: params.id }),
);
