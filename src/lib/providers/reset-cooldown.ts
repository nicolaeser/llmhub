import "server-only";

import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import db from "@/lib/db/prisma";
import { clearCooldowns, cooldownEnds } from "@/lib/gateway/routing/provider-health";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";

type ResetTarget = { id: string; scope: "endpoint" | "account" };

export async function resetCooldown(input: ResetTarget) {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (typeof input?.id !== "string" || !input.id.trim() || input.id.length > 200) throw new Error("VALIDATION");
  if (input.scope !== "endpoint" && input.scope !== "account") throw new Error("VALIDATION");

  const account = input.scope === "account";
  const routes = await db.orm.public.Deployment.where(account ? { providerId: input.id } : { id: input.id })
    .select("id")
    .include("provider", (provider) => provider.select("kind"))
    .all();
  const first = routes[0];
  if (!first) throw new Error("NOT_FOUND");
  if (account && (!first.provider || !isSignInKind(first.provider.kind))) throw new Error("VALIDATION");

  const cooling = await cooldownEnds(
    routes.map((route) => route.id),
    Date.now(),
  );
  const ids = routes.filter((route) => cooling.has(route.id)).map((route) => route.id);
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
  return { cleared: ids, blocked: 0, unknown: false };
}
