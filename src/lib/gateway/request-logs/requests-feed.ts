import "server-only";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { spendScopeKey } from "@/lib/auth/scope";
import { outsideConnect } from "@/lib/gateway/request-logs/request-log-where";
import type { LiveFeed, LiveRequests } from "@/types/live";
import type { SpendScope } from "@/types/structure";

export async function latestRequests(scope: SpendScope): Promise<LiveRequests> {
  const platform = !scope.orgId && !scope.userId;
  const [request, audit] = await Promise.all([
    db.orm.public.RequestLog.select("id", "createdAt")
      .where({ orgId: scope.orgId, userId: scope.userId })
      .where(outsideConnect)
      .orderBy((log) => log.createdAt.desc())
      .first(),
    platform
      ? db.orm.public.GatewayAuditLog.select("id", "createdAt")
          .orderBy((audit) => audit.createdAt.desc())
          .first()
      : null,
  ]);
  return {
    at: Date.now(),
    requestId: request?.id ?? null,
    requestAt: request?.createdAt.toISOString() ?? null,
    auditId: audit?.id ?? null,
    auditAt: audit?.createdAt.toISOString() ?? null,
  };
}

export const REQUESTS_FEED: LiveFeed<LiveRequests> = {
  topic: "requests",
  permission: PERMISSIONS.SPEND_READ,
  pollMs: 5_000,
  minGapMs: 2_000,
  scopeKey: spendScopeKey,
  load: (scope) => latestRequests(scope),
  full: (state) => state,
  change: (previous, next) => (previous.requestId === next.requestId && previous.auditId === next.auditId ? null : next),
};
