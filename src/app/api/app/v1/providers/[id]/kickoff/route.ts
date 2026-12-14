import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadKickoffDiagnostics } from "@/lib/providers/window-kickoff";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true, params: idParamsSchema },
  ({ params }) => loadKickoffDiagnostics(params.id),
);
