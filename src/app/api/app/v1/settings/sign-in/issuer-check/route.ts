import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { checkOidcIssuer } from "@/lib/settings/sign-in";
import { issuerCheckBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: issuerCheckBodySchema },
  ({ body }) => checkOidcIssuer(body),
);
