import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadCompanyMcpServers } from "@/lib/mcp/servers";
import { companyParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: { anyOf: [PERMISSIONS.SETTINGS_READ, PERMISSIONS.MCP_READ] }, params: companyParamsSchema },
  ({ params }) => loadCompanyMcpServers(params.id),
);
