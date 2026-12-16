import "server-only";
import { z } from "zod";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { API_PREFIX } from "@/lib/gateway/api-paths";
import { loadMediaCatalog } from "@/lib/gateway/media/media-catalog";
import { clearMediaPrice, setMediaPrice } from "@/lib/gateway/media/media-prices";
import { ApiProblem, fieldErrors } from "@/lib/http/problem";
import { mediaRatesSchema } from "@/schemas/media";
import type { AuthenticatedSession } from "@/types/auth";
import type { MediaCatalogModel } from "@/types/media";

const ratesBody = z.object({ rates: mediaRatesSchema });

function publicPath(path: string): string {
  return path.startsWith(`${API_PREFIX}/`) ? path : `${API_PREFIX}${path}`;
}

export async function mediaCatalogView(principal: AuthenticatedSession) {
  const catalog = await loadMediaCatalog();
  return {
    revision: catalog.revision,
    generatedAt: catalog.generatedAt,
    currency: catalog.currency,
    canManage: hasPerm(principal.permissions, PERMISSIONS.MODELS_MANAGE),
    routes: catalog.routes.map((route) => ({ ...route, path: publicPath(route.path) })),
    models: catalog.models,
  };
}

export async function putMediaPrice(alias: string, rates: unknown): Promise<MediaCatalogModel> {
  const parsed = ratesBody.safeParse({ rates });
  if (!parsed.success) {
    throw new ApiProblem("MEDIA_RATES_INVALID", "one or more rates are invalid", { errors: fieldErrors(parsed.error) });
  }
  try {
    return await setMediaPrice(alias, parsed.data.rates);
  } catch (err) {
    if (err instanceof Error && err.message === "INVALID_RATES") throw new ApiProblem("MEDIA_RATES_INVALID");
    throw err;
  }
}

export function deleteMediaPrice(alias: string): Promise<MediaCatalogModel> {
  return clearMediaPrice(alias);
}
