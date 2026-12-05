import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { draftMcpServerFromForm } from "@/lib/mcp/draft-form";
import { MAX_BUILDER_REQUEST_BYTES } from "@/schemas/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.MCP_MANAGE] };

export const maxDuration = 300;

export const POST = appRoute({ permission: MANAGER, platformOnly: true, form: MAX_BUILDER_REQUEST_BYTES }, ({ form }) =>
  draftMcpServerFromForm(form ?? new FormData()),
);
