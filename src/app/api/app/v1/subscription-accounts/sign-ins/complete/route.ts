import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { completeSignIn } from "@/lib/providers/connections";
import { signInCompleteSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: signInCompleteSchema },
  ({ body }) => completeSignIn(body),
);
