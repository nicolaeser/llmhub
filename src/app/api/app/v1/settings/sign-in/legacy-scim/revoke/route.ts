import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { revokeLegacyScim } from "@/lib/settings/sign-in";
import { scimStepUpSchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: scimStepUpSchema, stepUp: true },
  ({ body }) => revokeLegacyScim(body),
);
