import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { importSignInFile } from "@/lib/providers/auth-import";
import { signInFileBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: signInFileBodySchema },
  ({ body }) => importSignInFile(body.kind, body.content),
);
