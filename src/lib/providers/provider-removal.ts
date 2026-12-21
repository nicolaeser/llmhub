import "server-only";

import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { asStringArray } from "@/lib/gateway/core";
import { notifyLive } from "@/lib/updates/live-topics";
import { forgetJournalLogin } from "@/lib/gateway/upstreams/credentials";

type EmptiedGroup = {
  alias: string;
  enabled: boolean;
  billingMode: string;
  overflowGroup: string;
  fallbackGroups: unknown;
  autoRoutes: boolean | null;
  mergeSystemMessages: boolean;
  sessionAffinity: boolean;
  priceWindows: number;
  mediaPrice?: boolean;
};

export function catalogOwnedGroups(emptied: EmptiedGroup[], referenced: Set<string>): string[] {
  return emptied
    .filter(
      (group) =>
        group.enabled &&
        group.billingMode === "routed" &&
        group.autoRoutes === null &&
        !group.mergeSystemMessages &&
        !group.sessionAffinity &&
        !group.overflowGroup &&
        asStringArray(group.fallbackGroups).length === 0 &&
        group.priceWindows === 0 &&
        !group.mediaPrice &&
        !referenced.has(group.alias),
    )
    .map((group) => group.alias);
}

export async function removeProviderConnection(id: string) {
  const removed = await db.transaction(async (tx) => {
    const routes = await tx.orm.public.Deployment.where({ providerId: id }).select("groupAlias").all();
    const shared = await tx.orm.public.SubAddAccount.where({ providerId: id }).select("linkId").first();
    await tx.orm.public.Deployment.where({ providerId: id }).deleteAndCount();
    const row = await tx.orm.public.ProviderConnection.where({ id }).delete();
    if (!row) throw new Error("NOT_FOUND");
    if (shared?.linkId) {
      const link = await tx.orm.public.SubAddLink.where({ id: shared.linkId }).select("added").forUpdate().first();
      if (link && link.added > 0) {
        await atomic.increment(tx, "SubAddLink", { id: shared.linkId, added: link.added }, { added: -1 });
      }
    }
    const touched = [...new Set(routes.map((route) => route.groupAlias))];
    if (!touched.length) return { row, routes: 0, removedGroups: [], emptyGroups: [] };
    const emptied = await tx.orm.public.ModelGroup.where((group, { fns }) => fns.and(group.alias.in(touched), group.deployments.none()))
      .select("alias", "enabled", "billingMode", "overflowGroup", "fallbackGroups", "autoRoutes", "mergeSystemMessages", "sessionAffinity")
      .include("priceWindows", (windows) => windows.count())
      .all();
    const others = await tx.orm.public.ModelGroup.where((group) => group.alias.notIn(touched))
      .select("overflowGroup", "fallbackGroups")
      .all();
    const referenced = new Set(others.flatMap((group) => [group.overflowGroup, ...asStringArray(group.fallbackGroups)]));
    const emptiedAliases = emptied.map((group) => group.alias);
    const priced = emptiedAliases.length
      ? await tx.orm.public.MediaPrice.where((price) => price.alias.in(emptiedAliases))
          .select("alias")
          .all()
      : [];
    const pricedAliases = new Set(priced.map((price) => price.alias));
    const removedGroups = catalogOwnedGroups(
      emptied.map((group) => ({ ...group, mediaPrice: pricedAliases.has(group.alias) })),
      referenced,
    );
    if (removedGroups.length) {
      await tx.orm.public.ModelGroup.where((group) => group.alias.in(removedGroups)).deleteAndCount();
    }
    const emptyGroups = emptied.map((group) => group.alias).filter((alias) => !removedGroups.includes(alias));
    return { row, routes: routes.length, removedGroups, emptyGroups };
  });
  await forgetJournalLogin(id);
  notifyLive("limits");
  return removed;
}
