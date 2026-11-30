import "server-only";
import prisma from "@/lib/db/prisma";
import { CONNECT_USAGE_DAYS } from "@/lib/connect/protocol";
import { money } from "@/lib/utils/money";
import type { ConnectUsage } from "@/types/connect";

const DAY_MS = 86_400_000;

export const NO_USAGE: ConnectUsage = { requests: 0, tokens: 0, cost: 0 };

export function usageSince(now = Date.now()): Date {
  return new Date(now - CONNECT_USAGE_DAYS * DAY_MS);
}

export function addUsage(a: ConnectUsage, b: ConnectUsage): ConnectUsage {
  return { requests: a.requests + b.requests, tokens: a.tokens + b.tokens, cost: a.cost + b.cost };
}

export function totalUsage(parts: ConnectUsage[]): ConnectUsage {
  return parts.reduce(addUsage, NO_USAGE);
}

function usageKey(keyId: string, providerId: string): string {
  return `${keyId}\n${providerId}`;
}

export async function keyAccountUsage(keyIds: string[], since: Date): Promise<(keyId: string, providerId: string) => ConnectUsage> {
  const usage = new Map<string, ConnectUsage>();
  if (keyIds.length) {
    const groups = await prisma.requestLog.groupBy({
      by: ["keyId", "providerId"],
      where: { keyId: { in: keyIds }, createdAt: { gte: since } },
      _count: { _all: true },
      _sum: { cost: true, promptTokens: true, completionTokens: true },
    });
    for (const group of groups) {
      usage.set(usageKey(group.keyId, group.providerId), {
        requests: group._count._all,
        tokens: (group._sum.promptTokens ?? 0) + (group._sum.completionTokens ?? 0),
        cost: money(group._sum.cost),
      });
    }
  }
  return (keyId, providerId) => usage.get(usageKey(keyId, providerId)) ?? NO_USAGE;
}

export async function accountUsage(providerIds: string[], since: Date): Promise<(providerId: string) => ConnectUsage> {
  const usage = new Map<string, ConnectUsage>();
  if (providerIds.length) {
    const groups = await prisma.requestLog.groupBy({
      by: ["providerId"],
      where: { providerId: { in: providerIds }, createdAt: { gte: since } },
      _count: { _all: true },
      _sum: { cost: true, promptTokens: true, completionTokens: true },
    });
    for (const group of groups) {
      usage.set(group.providerId, {
        requests: group._count._all,
        tokens: (group._sum.promptTokens ?? 0) + (group._sum.completionTokens ?? 0),
        cost: money(group._sum.cost),
      });
    }
  }
  return (providerId) => usage.get(providerId) ?? NO_USAGE;
}
