import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testJevConnection } from "@/lib/settings/catalog";
import { jevConnectionTestBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: jevConnectionTestBodySchema },
  ({ body }) => testJevConnection(body),
);
