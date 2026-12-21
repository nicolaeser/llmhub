import "server-only";

import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import db from "@/lib/db/prisma";
import { clearCooldowns, cooldownDetails, cooldownEnds } from "@/lib/gateway/routing/provider-health";
import { ceilingHoldUntil, quotaExhausted } from "@/lib/gateway/routing/quota";
import { readStoredSnapshot } from "@/lib/gateway/upstreams/limit-store";
import { newestLimits } from "@/lib/gateway/upstreams/observed-limits";
import { isSignInKind, reportsLimits } from "@/lib/gateway/upstreams/provider-kinds";
import { limitsSnapshot } from "@/lib/gateway/upstreams/subscription-limits";

type ResetTarget = { id: string; scope: "endpoint" | "account" };

async function accountLimits(providerId: string) {
  const snapshot = await readStoredSnapshot(providerId);
  if (!snapshot?.limits || snapshot.error || (snapshot.fetchedAt === null && !snapshot.limits.observedAt)) return null;
  const local = limitsSnapshot(providerId);
  return local ? newestLimits(local, snapshot.limits) : snapshot.limits;
}

export async function resetCooldown(input: ResetTarget) {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (typeof input?.id !== "string" || !input.id.trim() || input.id.length > 200) throw new Error("VALIDATION");
  if (input.scope !== "endpoint" && input.scope !== "account") throw new Error("VALIDATION");

  const account = input.scope === "account";
  const routes = await db.orm.public.Deployment.where(account ? { providerId: input.id } : { id: input.id })
    .select("id", "model", "kind")
    .include("provider", (provider) => provider.select("id", "kind", "usageCeiling"))
    .all();
  const first = routes[0];
  if (!first) throw new Error("NOT_FOUND");
  const provider = first.provider;
  if (account && (!provider || !isSignInKind(provider.kind))) throw new Error("VALIDATION");

  const now = Date.now();
  const cooling = await cooldownEnds(
    routes.map((route) => route.id),
    now,
  );
  const held = routes.filter((route) => cooling.has(route.id));
  const checkQuota = reportsLimits(provider?.kind ?? first.kind);
  const limits = checkQuota && provider && held.length ? await accountLimits(provider.id) : null;
  if (held.length && checkQuota && !limits) return { cleared: [], blocked: held.length, unknown: true };

  const details = await cooldownDetails(cooling);
  const eligible = held.filter(({ id, model }) => {
    const failure = details.get(id);
    if (failure?.reason === "depleted" || (failure?.retryAt ?? 0) > now) return false;
    if (quotaExhausted(limits, model, now)) return false;
    return !provider || ceilingHoldUntil(limits, model, provider.usageCeiling, now) === null;
  });
  const ids = eligible.map((route) => route.id);
  if (ids.length) {
    await clearCooldowns(ids);
    await writeAudit({
      actor: session.user.id,
      action: "provider.cooldown_reset",
      objectType: account ? "provider" : "deployment",
      objectId: input.id,
      before: { cooldowns: ids.map((id) => ({ id, until: cooling.get(id) })) },
      after: { cleared: ids },
    });
  }
  return { cleared: ids, blocked: held.length - ids.length, unknown: false };
}
