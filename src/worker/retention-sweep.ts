import "server-only";

import db from "@/lib/db/prisma";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { DEFAULT_CONTENT_RETENTION_DAYS, DEFAULT_LOG_RETENTION_DAYS, DEFAULT_SECURITY_RETENTION_DAYS } from "@/lib/settings/retention-defaults";
import { contentMaxBytes, utcDayStart } from "@/lib/gateway/request-logs/content-size";
import type { ContentStoragePolicy } from "@/types/logs";
import type { Enterprise } from "@/types/settings";
import { heldCutoff } from "@/lib/compliance-archive/plan";
import type { RetentionHolds } from "@/types/archive";
import { retentionCutoff, shorterRetention } from "./retention";
import type { RetentionOptions, RetentionRun, RetentionStep, RetentionSweepOptions, RetentionTable, RetentionTask } from "@/types/jobs";

const RETENTION_CHUNK = 1_000;
const RETENTION_BUDGET_MS = 20_000;
export const RETENTION_LEASE = "retention_sweep_lock";
const RETENTION_LEASE_MS = 50_000;

async function deleteIds(ids: string[], take: number, remove: (ids: string[]) => Promise<number>): Promise<RetentionStep> {
  if (!ids.length) return { deleted: 0, more: false };
  const count = await remove(ids);
  return { deleted: count, more: ids.length >= take };
}

function dayOf(cutoff: Date): string {
  return utcDayStart(cutoff).toISOString().slice(0, 10);
}

const steps: Record<RetentionTable, (cutoff: Date, take: number) => Promise<RetentionStep>> = {
  requestContents: async (cutoff, take) => {
    const rows = await db.orm.public.RequestLogContent.select("logId", "createdAt")
      .where((content) => content.createdAt.lt(cutoff))
      .orderBy((content) => content.createdAt.asc())
      .limit(take)
      .all();
    if (!rows.length) return { deleted: 0, more: false };
    const count = await db.orm.public.RequestLogContent.where((content, { fns }) =>
      fns.and(
        content.createdAt.lt(cutoff),
        fns.or(...rows.map((row) => fns.and(content.logId.eq(row.logId), content.createdAt.eq(row.createdAt)))),
      ),
    ).deleteAndCount();
    return { deleted: count, more: rows.length >= take };
  },
  requestLogs: async (cutoff, take) => {
    const rows = await db.orm.public.RequestLog.select("id")
      .where((log) => log.createdAt.lt(cutoff))
      .orderBy((log) => log.createdAt.asc())
      .limit(take)
      .all();
    return deleteIds(
      rows.map((row) => row.id),
      take,
      (ids) => db.orm.public.RequestLog.where((log) => log.id.in(ids)).deleteAndCount(),
    );
  },
  toolExecutions: async (cutoff, take) => {
    const rows = await db.orm.public.ToolExecution.select("id")
      .where((execution) => execution.startedAt.lt(cutoff))
      .orderBy((execution) => execution.startedAt.asc())
      .limit(take)
      .all();
    return deleteIds(
      rows.map((row) => row.id),
      take,
      (ids) => db.orm.public.ToolExecution.where((execution) => execution.id.in(ids)).deleteAndCount(),
    );
  },
  securityEvents: async (cutoff, take) => {
    const rows = await db.orm.public.UserSecurityEvent.select("id")
      .where((event) => event.createdAt.lt(cutoff))
      .orderBy((event) => event.createdAt.asc())
      .limit(take)
      .all();
    return deleteIds(
      rows.map((row) => row.id),
      take,
      (ids) => db.orm.public.UserSecurityEvent.where((event) => event.id.in(ids)).deleteAndCount(),
    );
  },
  spendEvents: async (cutoff, take) => {
    const rows = await db.orm.public.SpendEvent.select("id")
      .where((event) => event.createdAt.lt(cutoff))
      .orderBy((event) => event.createdAt.asc())
      .limit(take)
      .all();
    return deleteIds(
      rows.map((row) => row.id),
      take,
      (ids) => db.orm.public.SpendEvent.where((event) => event.id.in(ids)).deleteAndCount(),
    );
  },
  usageRows: async (cutoff) => {
    const oldest = await db.orm.public.UsageDaily.select("day")
      .where((row) => row.day.lt(dayOf(cutoff)))
      .orderBy((row) => row.day.asc())
      .first();
    if (!oldest) return { deleted: 0, more: false };
    const count = await db.orm.public.UsageDaily.where({ day: oldest.day }).deleteAndCount();
    return { deleted: count, more: true };
  },
  usageLabelRows: async (cutoff) => {
    const oldest = await db.orm.public.UsageLabelDaily.select("day")
      .where((row) => row.day.lt(dayOf(cutoff)))
      .orderBy((row) => row.day.asc())
      .first();
    if (!oldest) return { deleted: 0, more: false };
    const count = await db.orm.public.UsageLabelDaily.where({ day: oldest.day }).deleteAndCount();
    return { deleted: count, more: true };
  },
  auditLogs: async (cutoff, take) => {
    const rows = await db.orm.public.GatewayAuditLog.select("id")
      .where((audit) => audit.createdAt.lt(cutoff))
      .orderBy((audit) => audit.createdAt.asc())
      .limit(take)
      .all();
    return deleteIds(
      rows.map((row) => row.id),
      take,
      (ids) => db.orm.public.GatewayAuditLog.where((audit) => audit.id.in(ids)).deleteAndCount(),
    );
  },
  approvalRequests: async (cutoff, take) => {
    const rows = await db.orm.public.ApprovalRequest.select("id")
      .where({ status: "rejected" })
      .where((request) => request.decidedAt.lt(cutoff))
      .orderBy((request) => request.decidedAt.asc())
      .limit(take)
      .all();
    return deleteIds(
      rows.map((row) => row.id),
      take,
      (ids) =>
        db.orm.public.ApprovalRequest.where({ status: "rejected" })
          .where((request) => request.id.in(ids))
          .deleteAndCount(),
    );
  },
};

function retentionDaysOf(enterprise: Enterprise): Record<RetentionTable, number> {
  const log = enterprise.log_retention_days ?? DEFAULT_LOG_RETENTION_DAYS;
  const content = enterprise.content_retention_days ?? DEFAULT_CONTENT_RETENTION_DAYS;
  const audit = enterprise.audit_retention_days ?? 0;
  return {
    requestContents: content,
    requestLogs: log,
    toolExecutions: shorterRetention(log, content),
    securityEvents: enterprise.security_retention_days ?? DEFAULT_SECURITY_RETENTION_DAYS,
    spendEvents: enterprise.spend_retention_days ?? 0,
    usageRows: enterprise.usage_retention_days ?? 0,
    usageLabelRows: enterprise.usage_retention_days ?? 0,
    auditLogs: audit,
    approvalRequests: audit,
  };
}

export function contentStoragePolicy(enterprise: Enterprise, now: Date, holds: RetentionHolds = {}): ContentStoragePolicy {
  const today = utcDayStart(now);
  const hold = holds.requestContents;
  return {
    now,
    cutoff: hold === null ? null : hold && hold < today ? hold : today,
    maxBytes: contentMaxBytes(enterprise.content_max_gb),
  };
}

function retentionTasks(enterprise: Enterprise, now: Date, holds: RetentionHolds): RetentionTask[] {
  const days = retentionDaysOf(enterprise);
  return (Object.keys(steps) as RetentionTable[]).flatMap((name) => {
    const hold = holds[name];
    const cutoff = hold === null ? null : heldCutoff(retentionCutoff(days[name], now), hold);
    return cutoff ? [{ name, step: (take: number) => steps[name](cutoff, take) }] : [];
  });
}

export async function runRetention(tasks: RetentionTask[], options: RetentionOptions = {}): Promise<RetentionRun> {
  const take = Math.max(1, Math.trunc(options.chunk ?? RETENTION_CHUNK));
  const clock = options.clock ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? RETENTION_BUDGET_MS);
  const deleted: Partial<Record<RetentionTable, number>> = {};
  let pending = tasks;
  while (pending.length && clock() < deadline) {
    const next: RetentionTask[] = [];
    for (const task of pending) {
      if (clock() >= deadline) {
        next.push(task);
        continue;
      }
      try {
        const step = await task.step(take);
        deleted[task.name] = (deleted[task.name] ?? 0) + step.deleted;
        if (step.more) next.push(task);
      } catch (err) {
        logger.error("worker.job_failed", { job: `retention:${task.name}`, ...errorFields(err) });
      }
    }
    pending = next;
  }
  return { deleted, backlog: pending.map((task) => task.name) };
}

export async function runRetentionSweep(enterprise: Enterprise, now: Date, options: RetentionSweepOptions = {}): Promise<RetentionRun | null> {
  const tasks = retentionTasks(enterprise, now, options.holds ?? {});
  if (!tasks.length) return { deleted: {}, backlog: [] };
  const leaseKey = options.leaseKey ?? RETENTION_LEASE;
  const token = await acquireLease(leaseKey, RETENTION_LEASE_MS);
  if (!token) return null;
  try {
    return await runRetention(tasks, options);
  } finally {
    await releaseLease(leaseKey, token);
  }
}
