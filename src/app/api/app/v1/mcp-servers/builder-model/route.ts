import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { setBuilderModel } from "@/lib/mcp/builder";
import { builderModelBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const PUT = appRoute({ permission: MANAGER, platformOnly: true, body: builderModelBodySchema }, ({ body }) =>
  setBuilderModel(body.model),
);
