import { appRoute } from "@/lib/app-api/http";
import { revokeConnectedApp } from "@/lib/oauth/grants";
import { connectedAppParamsSchema } from "@/schemas/app/mcp-tokens";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: null, params: connectedAppParamsSchema },
  ({ params }) => revokeConnectedApp(params.id),
);
