import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadCatalog } from "@/lib/models/catalog";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.MODELS_READ, platformOnly: true }, () => loadCatalog());
