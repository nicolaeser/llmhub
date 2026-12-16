import { mediaCatalogView } from "@/lib/app-api/media";
import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.MODELS_READ, platformOnly: true }, ({ principal }) =>
  mediaCatalogView(principal),
);
