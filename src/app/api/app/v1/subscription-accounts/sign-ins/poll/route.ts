import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { pollSignIn } from "@/lib/providers/connections";
import { signInPollSchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: signInPollSchema },
  ({ body }) => pollSignIn(body),
);
