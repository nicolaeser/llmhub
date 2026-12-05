import { appRoute } from "@/lib/app-api/http";
import { MCP_INSTALLER } from "@/lib/app-api/permission-rules";
import { disconnectInstallationOAuth, installationOAuthHandoff } from "@/lib/mcp/server-oauth";
import { emptyBodySchema } from "@/schemas/app/auth";
import { installationParamsSchema } from "@/schemas/app/mcp";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: MCP_INSTALLER, params: installationParamsSchema, body: emptyBodySchema },
  ({ params }) => installationOAuthHandoff({ serverId: params.id, orgId: params.companyId }),
);

export const DELETE = appRoute(
  { permission: MCP_INSTALLER, params: installationParamsSchema },
  ({ params }) => disconnectInstallationOAuth({ serverId: params.id, orgId: params.companyId }),
);
