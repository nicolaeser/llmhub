import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveBuilderJevModel } from "@/lib/mcp/builder";
import { builderModelBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const PUT = appRoute({ permission: MANAGER, platformOnly: true, body: builderModelBodySchema }, ({ body }) =>
  saveBuilderJevModel(body.model),
);
