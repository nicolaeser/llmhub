import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { joinConnectLink } from "@/lib/connect/links";
import { connectJoinBodySchema } from "@/schemas/app/connect";

export const dynamic = "force-dynamic";

export const maxDuration = 60;

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: connectJoinBodySchema },
  ({ body }) => joinConnectLink(body),
);
