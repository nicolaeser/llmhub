import "server-only";
import {
  assignCatalogEntry,
  setCatalogEntryActive,
  setCatalogGroupActive,
  setCatalogGroupAutoRoutes,
} from "@/lib/models/catalog";

type CatalogView = Awaited<ReturnType<typeof setCatalogGroupActive>>;

export async function patchCatalogGroup(alias: string, patch: { active?: boolean; autoRoutes?: boolean | null }) {
  let view: CatalogView | null = null;
  if (patch.active !== undefined) view = await setCatalogGroupActive({ alias, active: patch.active });
  if (patch.autoRoutes !== undefined) view = await setCatalogGroupAutoRoutes({ alias, autoRoutes: patch.autoRoutes });
  if (!view) throw new Error("VALIDATION");
  return view;
}

export async function patchCatalogEntry(input: {
  providerId: string;
  upstreamId: string;
  active?: boolean;
  groupAlias?: string;
}) {
  const ref = { providerId: input.providerId, upstreamId: input.upstreamId };
  let view: CatalogView | null = null;
  if (input.groupAlias !== undefined) view = await assignCatalogEntry({ ...ref, alias: input.groupAlias });
  if (input.active !== undefined) view = await setCatalogEntryActive({ ...ref, active: input.active });
  if (!view) throw new Error("VALIDATION");
  return view;
}
