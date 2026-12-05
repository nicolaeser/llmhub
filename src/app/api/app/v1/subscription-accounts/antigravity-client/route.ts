import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadAntigravityConfig, saveAntigravityConfig } from "@/lib/providers/account-routing";
import { antigravitySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true }, () =>
  loadAntigravityConfig(),
);

export const PUT = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: antigravitySchema },
  ({ body }) => saveAntigravityConfig(body),
);
