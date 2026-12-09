import { appRoute, deprecatedAppRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { draftMcpServerFromForm } from "@/lib/mcp/draft-form";
import { MAX_BUILDER_REQUEST_BYTES } from "@/schemas/mcp";

export const dynamic = "force-dynamic";

const MANAGER = { anyOf: [PERMISSIONS.MCP_MANAGE] };

export const maxDuration = 300;

export const POST = deprecatedAppRoute(
  appRoute({ permission: MANAGER, platformOnly: true, form: MAX_BUILDER_REQUEST_BYTES }, ({ form }) =>
    draftMcpServerFromForm(form ?? new FormData()),
  ),
  {
    since: new Date("2026-12-09T00:00:00Z"),
    sunset: new Date("2027-03-09T00:00:00Z"),
    successor: "/api/app/v1/mcp-servers/builds",
  },
);
