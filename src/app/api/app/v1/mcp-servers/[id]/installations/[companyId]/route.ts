import { appRoute } from "@/lib/app-api/http";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { saveServerInstallation } from "@/lib/mcp/catalog-console";
import { installationParamsSchema, mcpInstallationBodySchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: MCP_INSTALLER,
    params: installationParamsSchema,
    body: mcpInstallationBodySchema,
  },
  ({ params, body }) => saveServerInstallation({ ...body, serverId: params.id, orgId: params.companyId }),
);
