import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { latestMcpBuild } from "@/lib/mcp/docs-build";
import { startMcpBuildFromForm } from "@/lib/mcp/draft-form";
import { MAX_BUILDER_REQUEST_BYTES } from "@/schemas/mcp";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const GET = appRoute({ permission: MANAGER, platformOnly: true }, () => latestMcpBuild());

export const POST = appRoute({ permission: MANAGER, platformOnly: true, form: MAX_BUILDER_REQUEST_BYTES }, ({ form }) =>
  startMcpBuildFromForm(form ?? new FormData()),
);
