import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createConnectShare } from "@/lib/connect/shares";
import { connectShareCreateBodySchema } from "@/schemas/app/connect";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: connectShareCreateBodySchema, stepUp: true },
  ({ body }) => createConnectShare(body),
);
