import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { startSignIn } from "@/lib/providers/connections";
import { signInStartSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: signInStartSchema },
  ({ body }) => startSignIn(body.kind),
);
