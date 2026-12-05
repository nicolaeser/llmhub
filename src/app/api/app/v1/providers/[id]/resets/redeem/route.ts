import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { redeemProviderReset } from "@/lib/providers/resets";
import { resetRedeemSchema } from "@/schemas/app/providers";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema, body: resetRedeemSchema },
  ({ params, body }) => redeemProviderReset({ id: params.id, choice: body.choice }),
);
