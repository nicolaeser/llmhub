import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { importAuthFiles } from "@/lib/providers/auth-import";
import { authFilesBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: authFilesBodySchema },
  ({ body }) => importAuthFiles(body.files),
);
