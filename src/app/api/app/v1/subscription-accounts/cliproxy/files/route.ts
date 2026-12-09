import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { listCliProxyAuthFiles } from "@/lib/providers/cliproxy-import";
import { cliProxyFilesBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: cliProxyFilesBodySchema },
  ({ body }) => listCliProxyAuthFiles(body),
);
