import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resetCooldown } from "@/lib/providers/reset-cooldown";
import { cooldownResetSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: cooldownResetSchema },
  ({ body }) => resetCooldown(body),
);
