import "server-only";
import prisma from "@/lib/db/prisma";
import { clearCooldowns } from "@/lib/gateway/routing/provider-health";
import { clearRefreshBackoff } from "@/lib/gateway/upstreams/credentials";
import { restartLimits } from "@/lib/gateway/upstreams/limit-store";
import { forgetLimits } from "@/lib/gateway/upstreams/subscription-limits";

async function clearAccountCooldowns(providerId: string): Promise<void> {
  const routes = await prisma.deployment.findMany({ where: { providerId }, select: { id: true } });
  await clearCooldowns(routes.map((route) => route.id));
}

export async function reactivateAccount(providerId: string): Promise<void> {
  await clearAccountCooldowns(providerId);
  await forgetLimits(providerId);
  await clearRefreshBackoff(providerId);
}

export async function restartAccount(providerId: string): Promise<void> {
  await clearAccountCooldowns(providerId);
  await restartLimits(providerId);
  await clearRefreshBackoff(providerId);
}
