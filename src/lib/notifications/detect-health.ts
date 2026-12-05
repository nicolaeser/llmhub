import "server-only";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deploymentHealth } from "@/lib/gateway/routing/provider-health";
import { accountLabel, loadDetectionState, storeDetectionState } from "@/lib/notifications/detection";
import { publishNotifications } from "@/lib/notifications/publish";
import type { NotificationAudience, NotificationDraft } from "@/types/notifications";

const AUDIENCE: NotificationAudience = {
  kind: "permission",
  permission: PERMISSIONS.PROVIDERS_READ,
  orgId: null,
  platformOnly: true,
};

const HEALTH_SPAN_MINUTES = 15;

export async function notifyHealthTransitions(now = Date.now()): Promise<number> {
  const [deployments, logins] = await Promise.all([
    db.orm.public.Deployment.where((row) => row.providerId.isNotNull())
      .select("id", "model", "providerId")
      .include("provider", (provider) => provider.select("name"))
      .all(),
    db.orm.public.ProviderLogin.select("providerId", "status", "account")
      .include("provider", (provider) => provider.select("name"))
      .all(),
  ]);
  const { states } = await deploymentHealth(
    deployments.map((row) => row.id),
    HEALTH_SPAN_MINUTES,
    now,
  );
  const down = (id: string) => {
    const until = states.get(id)?.cooldownUntil;
    return typeof until === "number" && until > now;
  };
  const { state: previous, first } = await loadDetectionState("notify_health");
  const next: Record<string, string> = {};
  const drafts: NotificationDraft[] = [];
  const stampOf = new Date(now).toISOString();
  const providers = new Map<string, { name: string; ids: string[] }>();
  for (const row of deployments) {
    const providerId = row.providerId as string;
    const entry = providers.get(providerId) ?? { name: row.provider?.name ?? "", ids: [] };
    entry.ids.push(row.id);
    providers.set(providerId, entry);
  }
  for (const [providerId, provider] of providers) {
    const allDown = provider.ids.length > 0 && provider.ids.every(down);
    const key = `provider:${providerId}`;
    next[key] = allDown ? "down" : "up";
    const was = previous[key] ?? "up";
    if (!first && was !== next[key]) {
      drafts.push({
        type: allDown ? "provider_unhealthy" : "provider_recovered",
        params: { provider: provider.name },
        target: { kind: "provider", id: providerId },
        audience: AUDIENCE,
        dedupeKey: `${allDown ? "provider_unhealthy" : "provider_recovered"}:${providerId}:${stampOf}`,
      });
    }
    for (const row of deployments.filter((deployment) => deployment.providerId === providerId)) {
      const deploymentKey = `deployment:${row.id}`;
      const isDown = down(row.id);
      next[deploymentKey] = isDown ? "down" : "up";
      const wasDown = (previous[deploymentKey] ?? "up") === "down";
      if (first || allDown || was === "down" || wasDown === isDown) continue;
      const type = isDown ? "deployment_unhealthy" : "deployment_recovered";
      drafts.push({
        type,
        params: { provider: provider.name, model: row.model },
        target: { kind: "provider", id: providerId },
        audience: AUDIENCE,
        dedupeKey: `${type}:${row.id}:${stampOf}`,
      });
    }
  }
  for (const login of logins) {
    const key = `login:${login.providerId}`;
    next[key] = login.status;
    if (first || previous[key] !== "active" || login.status !== "expired") continue;
    drafts.push({
      type: "account_signed_out",
      params: { provider: login.provider?.name ?? "", account: accountLabel(login.account) },
      target: { kind: "subscription-account", id: login.providerId },
      audience: AUDIENCE,
      dedupeKey: `account_signed_out:${login.providerId}:${stampOf}`,
    });
  }
  const written = drafts.length ? await publishNotifications(drafts) : 0;
  await storeDetectionState("notify_health", previous, next);
  return written;
}
