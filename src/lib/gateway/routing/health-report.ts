import "server-only";

import db from "@/lib/db/prisma";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import {
  COOLDOWN_MS,
  cooldownDetails,
  deploymentHealth,
  HEALTH_RETENTION_MINUTES,
  rejectedCooldowns,
  summarizeHealth,
} from "@/lib/gateway/routing/provider-health";
import type { DeploymentHealthView, HealthReport } from "@/types/provider-health";

function severity(view: DeploymentHealthView): number {
  if (view.cooldownUntil) return 0;
  if (view.failures) return 1;
  if (view.attempts) return 2;
  return 3;
}

function byUrgency(a: DeploymentHealthView, b: DeploymentHealthView): number {
  return (
    severity(a) - severity(b) ||
    b.errorRate - a.errorRate ||
    b.attempts - a.attempts ||
    a.alias.localeCompare(b.alias) ||
    a.model.localeCompare(b.model)
  );
}

export async function loadProviderHealth(minutes = 15): Promise<HealthReport> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_READ);
  const span = Math.min(HEALTH_RETENTION_MINUTES, Math.max(1, Math.trunc(Number(minutes)) || 15));
  const rows = await db.orm.public.Deployment.select("id", "groupAlias", "kind", "model")
    .include("provider", (provider) =>
      provider
        .select("id", "name")
        .include("login", (login) => login.select("account"))
        .include("connect", (connect) => connect.select("account")),
    )
    .all();
  const now = Date.now();
  const { backend, states } = await deploymentHealth(
    rows.map((row) => row.id),
    span,
    now,
  );
  const cooling = new Map<string, number>();
  for (const [id, state] of states) if (state.cooldownUntil) cooling.set(id, state.cooldownUntil);
  const [rejected, details] = await Promise.all([rejectedCooldowns([...cooling.keys()], now), cooldownDetails(cooling)]);
  const deployments = rows.flatMap((row) => {
    const state = states.get(row.id);
    if (!state) return [];
    return [
      {
        id: row.id,
        alias: row.groupAlias,
        model: row.model,
        kind: row.kind,
        provider: row.provider?.name ?? "",
        providerId: row.provider?.id ?? null,
        account: row.provider?.connect?.account ?? row.provider?.login?.account ?? "",
        cooldown: details.get(row.id) ?? null,
        cooldownUntil: state.cooldownUntil,
        rejected: rejected.has(row.id),
        ...summarizeHealth(state),
      },
    ];
  });
  return {
    canManage: hasPerm(session.permissions, PERMISSIONS.PROVIDERS_MANAGE),
    minutes: span,
    backend,
    generatedAt: now,
    cooldownMs: COOLDOWN_MS,
    withTraffic: deployments.filter((row) => row.attempts > 0).length,
    deployments: deployments.sort(byUrgency),
  };
}
