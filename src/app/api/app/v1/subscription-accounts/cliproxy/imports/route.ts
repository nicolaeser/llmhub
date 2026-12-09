import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { importCliProxyAuthFiles } from "@/lib/providers/cliproxy-import";
import { cliProxyImportBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: cliProxyImportBodySchema },
  ({ body }) => importCliProxyAuthFiles(body),
);
