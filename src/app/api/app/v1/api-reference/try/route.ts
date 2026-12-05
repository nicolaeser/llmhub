import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { tryGatewayRequest } from "@/lib/gateway/endpoints/api-try";
import { apiTrySchema } from "@/schemas/app/developer";

export const dynamic = "force-dynamic";

export const maxDuration = 300;

export const POST = appRoute({ permission: PERMISSIONS.PLAYGROUND_USE, body: apiTrySchema }, ({ principal, body }) =>
  tryGatewayRequest(principal.user.id, body),
);
