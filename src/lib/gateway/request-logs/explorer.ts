import "server-only";

import db from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, seesAllSpend, spendScope } from "@/lib/auth/scope";
import { writeAudit } from "@/lib/audit";
import { findRequestLogDetail, requestLogLabels, requestLogRow } from "@/lib/gateway/request-logs/request-log-detail";
import { parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import { auditLogWhere, requestLogWhere, spendEventWhere } from "@/lib/gateway/request-logs/request-log-where";
import { keyBudgetUsage } from "@/lib/tenancy/budgets";
import { money } from "@/lib/utils/money";
import type { LiveKeyUsage, LogOptions } from "@/types/logs";

const OPTION_LIMIT = 500;
const NEW_LOGS_CAP = 1000;

export async function loadLogs(input?: { page?: number; pageSize?: number; filters?: unknown }) {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const scoped = seesAllSpend(session) && !companyOf(session);
  const scope = spendScope(session);
  const page = Math.max(1, Math.trunc(input?.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(10, Math.trunc(input?.pageSize ?? 50) || 50));
  const skip = (page - 1) * pageSize;
  const filters = parseLogFilters(input?.filters);
  const requestWhere = requestLogWhere(filters, scope);
  const spendWhere = spendEventWhere(filters, scope);
  const auditWhere = auditLogWhere(filters, hasPerm(session.permissions, PERMISSIONS.PROVIDERS_READ));
  const [requests, spend, audit, requestTotal, spendTotal, auditTotal] = await Promise.all([
    db.orm.public.RequestLog.include("contents", (contents) => contents.select("logId").limit(1))
      .where(requestWhere)
      .orderBy((log) => log.createdAt.desc())
      .offset(skip)
      .limit(pageSize)
      .all(),
    db.orm.public.SpendEvent.where(spendWhere)
      .orderBy((event) => event.createdAt.desc())
      .offset(skip)
      .limit(pageSize)
      .all(),
    scoped
      ? db.orm.public.GatewayAuditLog.where(auditWhere)
          .orderBy((row) => row.createdAt.desc())
          .offset(skip)
          .limit(pageSize)
          .all()
      : [],
    db.orm.public.RequestLog.where(requestWhere).aggregate((aggregate) => ({ total: aggregate.count() })),
    db.orm.public.SpendEvent.where(spendWhere).aggregate((aggregate) => ({ total: aggregate.count() })),
    scoped ? db.orm.public.GatewayAuditLog.where(auditWhere).aggregate((aggregate) => ({ total: aggregate.count() })) : { total: 0 },
  ]);
  const actorIds = [...new Set(audit.map((row) => row.actor))];
  const [names, actors] = await Promise.all([
    requestLogLabels(requests),
    actorIds.length
      ? db.orm.public.User.select("id", "username")
          .where((user) => user.id.in(actorIds))
          .all()
      : [],
  ]);
  const actorNames = new Map(actors.map((user) => [user.id, user.username]));
  return {
    canAudit: scoped,
    page,
    pageSize,
    requestTotal: requestTotal.total,
    spendTotal: spendTotal.total,
    auditTotal: auditTotal.total,
    requests: requests.map((row) => requestLogRow(row, names)),
    spend: spend.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      model: r.model,
      spend: money(r.cost),
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
    })),
    audit: audit.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      actor: actorNames.get(r.actor) ?? r.actor,
      action: r.action,
      objectType: r.objectType,
      objectId: r.objectId,
      before: r.beforeJson,
      after: r.afterJson,
    })),
  };
}

export async function countNewLogs(input: { since: string; filters?: unknown }) {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const since = new Date(typeof input?.since === "string" ? input.since : "");
  if (Number.isNaN(since.getTime())) throw new Error("VALIDATION");
  const where = requestLogWhere(parseLogFilters(input.filters), spendScope(session));
  const recent = await db.orm.public.RequestLog.select("id")
    .where(where)
    .where((log) => log.createdAt.gt(since))
    .limit(NEW_LOGS_CAP)
    .all();
  const count = recent.length;
  return { count, capped: count >= NEW_LOGS_CAP };
}

export async function loadLogKeyUsage(input: { keyId: unknown }): Promise<LiveKeyUsage> {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const keyId = typeof input?.keyId === "string" ? input.keyId.trim().slice(0, 64) : "";
  if (!keyId) throw new Error("MISSING_ID");
  const at = Date.now();
  return { at, usage: await keyBudgetUsage(spendScope(session), keyId, new Date(at)) };
}

export async function loadLogOptions() {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const company = companyOf(session);
  const scoped = seesAllSpend(session);
  const [models, keys, users] = await Promise.all([
    db.orm.public.ModelGroup.select("alias")
      .orderBy((group) => group.alias.asc())
      .limit(OPTION_LIMIT)
      .all(),
    db.orm.public.VirtualKey.select("id", "keyAlias", "prefix")
      .where({ orgId: company || undefined, userId: scoped ? undefined : session.user.id })
      .orderBy((key) => key.keyAlias.asc())
      .limit(OPTION_LIMIT)
      .all(),
    scoped
      ? db.orm.public.User.select("id", "username")
          .where({ orgId: company || undefined })
          .orderBy((user) => user.username.asc())
          .limit(OPTION_LIMIT)
          .all()
      : [],
  ]);
  return {
    models: models.map((model) => model.alias),
    keys: keys.map((key) => ({ id: key.id, label: key.keyAlias || key.prefix })),
    users: users.map((user) => ({ id: user.id, label: user.username })),
  } satisfies LogOptions;
}

export async function loadLogDetail(id: string) {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  if (typeof id !== "string" || !id) throw new Error("MISSING_ID");
  const detail = await findRequestLogDetail(session, id);
  if (!detail) throw new Error("NOT_FOUND");
  if (detail.content) {
    await writeAudit({
      actor: session.user.id,
      action: "log.content_view",
      objectType: "request_log",
      objectId: detail.id,
    });
  }
  return detail;
}
