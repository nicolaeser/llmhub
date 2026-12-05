import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createProvider, loadProviderConsole } from "@/lib/providers/connections";
import { providerCreateBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true }, () =>
  loadProviderConsole(),
);

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: providerCreateBodySchema },
  ({ body }) => createProvider(body),
);
