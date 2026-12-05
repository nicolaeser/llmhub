import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { refreshCatalog } from "@/lib/models/catalog";
import { emptyBodySchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, body: emptyBodySchema }, () =>
  refreshCatalog(),
);
