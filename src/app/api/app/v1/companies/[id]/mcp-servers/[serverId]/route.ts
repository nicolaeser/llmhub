import { appRoute } from "@/lib/app-api/http";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { saveCompanyMcpInstallation } from "@/lib/mcp/servers";
import { companyInstallationSchema, companyServerParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  {
    permission: MCP_INSTALLER,
    params: companyServerParamsSchema,
    body: companyInstallationSchema,
  },
  ({ params, body }) => saveCompanyMcpInstallation({ ...body, serverId: params.serverId, orgId: params.id }),
);
