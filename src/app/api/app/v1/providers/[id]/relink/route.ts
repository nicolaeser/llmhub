import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { relinkProvider } from "@/lib/providers/connections";
import { providerRelinkSchema } from "@/schemas/app/providers";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema, body: providerRelinkSchema },
  ({ params, body }) => relinkProvider({ id: params.id, signIn: body.signIn }),
);
