import { appRoute } from "@/lib/app-api/http";
import { appCompanyMcpServers } from "@/lib/app-api/mcp-instances";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { companyParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: { anyOf: [PERMISSIONS.MCP_READ] }, params: companyParamsSchema },
  ({ params }) => appCompanyMcpServers(params.id),
);
