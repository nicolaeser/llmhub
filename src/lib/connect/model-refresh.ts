import "server-only";
import db from "@/lib/db/prisma";
import { syncLeasedLink, syncLinks, withLinkLease } from "@/lib/connect/link-sync";
import type { ConnectSyncOptions, ConnectSyncResult, ConnectSyncTotals } from "@/types/connect";

const CATALOG_REFRESH_LEAD_MS = 60_000;

export async function refreshConnectLink(
  linkId: string,
  actor: string,
  options: Pick<ConnectSyncOptions, "catalogDelayMs"> = {},
): Promise<ConnectSyncResult | null> {
  return withLinkLease(linkId, () => syncLeasedLink(linkId, actor, { ...options, forceModels: true }));
}

export async function refreshConnectAccount(linkId: string, actor: string): Promise<void> {
  const result = await refreshConnectLink(linkId, actor);
  if (!result) throw new Error("CONFLICT");
  if (result.failure) throw new Error(result.failure);
}

export async function refreshAllConnectLinks(actor: string): Promise<ConnectSyncTotals> {
  const links = await db.orm.public.ConnectLink.select("id").all();
  const synced = await syncLinks(
    links.map((link) => link.id),
    (linkId) => refreshConnectLink(linkId, actor),
  );
  return { total: links.length, synced };
}

export async function refreshConnectLinksBeforeCatalog(actor: string): Promise<number> {
  const links = await db.orm.public.ConnectLink.where((link) => link.status.neq("revoked"))
    .select("id")
    .all();
  return syncLinks(
    links.map((link) => link.id),
    (linkId) => refreshConnectLink(linkId, actor, { catalogDelayMs: CATALOG_REFRESH_LEAD_MS }),
  );
}
