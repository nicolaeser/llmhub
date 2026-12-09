import "server-only";

import db from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, spendScope } from "@/lib/auth/scope";
import { asRecord } from "@/lib/gateway/core";
import { CLIENT_CLOSED_STATUS } from "@/lib/gateway/errors";
import { requestTranscript, responseTranscript } from "@/lib/gateway/request-logs/log-content";
import { requestLogLabels, requestLogRow } from "@/lib/gateway/request-logs/request-log-detail";
import { parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import { allOf, requestLogWhere, type RowFilter } from "@/lib/gateway/request-logs/request-log-where";
import { SessionChatBuilder } from "@/lib/gateway/request-logs/session-chat";
import {
  ACTIVE_SESSION_MS,
  accountSwitchFlags,
  countAccountSwitches,
  countPinnedAccounts,
  leadingAgent,
  sessionKey,
  sessionModels,
  sessionSpan,
  switchesPossible,
} from "@/lib/gateway/request-logs/session-stats";
import { money } from "@/lib/utils/money";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  AccountStep,
  LogFilterValues,
  LogSessionAccount,
  LogSessionChat,
  LogSessionDetail,
  LogSessionList,
  LogSessionRef,
  LogSessionRow,
  LogSessionSort,
  LogSessionSortKey,
} from "@/types/logs";
import type { SpendScope } from "@/types/structure";

export const SESSION_EXPORT_LIMIT = 1_000;
const SESSION_COUNT_CAP = 10_000;
const TIMELINE_PAGE_SIZE = 100;
const CHAT_REQUEST_LIMIT = 200;
const CHAT_CHUNK_SIZE = 20;
const MAX_SESSION_ID = 512;
const MAX_REF_ID = 64;
const SESSION_SORTS: readonly LogSessionSortKey[] = ["recent", "cost", "requests"];
const RECENT_FIRST: LogSessionSort = { by: "recent", direction: "desc" };

type LogFilter = RowFilter<"RequestLog">;

const failed: LogFilter = (log, { fns }) => fns.and(log.status.gte(400), log.status.neq(CLIENT_CLOSED_STATUS));
const withAccount: LogFilter = (log) => log.providerId.neq("");

function refOf(row: LogSessionRef): LogSessionRef {
  return { sessionId: row.sessionId, keyId: row.keyId, userId: row.userId };
}

function byKey<T extends LogSessionRef>(rows: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const key = sessionKey(row);
    const list = grouped.get(key);
    if (list) list.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

function refsWhere(refs: LogSessionRef[]): LogFilter {
  return (log, { fns }) =>
    fns.or(
      ...refs.map((ref) => fns.and(log.sessionId.eq(ref.sessionId), log.keyId.eq(ref.keyId), log.userId.eq(ref.userId))),
    );
}

function scopeWhere(scope: SpendScope): LogFilter {
  return (log, { fns }) =>
    fns.and(
      ...(scope.orgId !== undefined ? [log.orgId.eq(scope.orgId)] : []),
      ...(scope.userId !== undefined ? [log.userId.eq(scope.userId)] : []),
    );
}

function sessionsWhere(filters: LogFilterValues, scope: SpendScope): LogFilter {
  return allOf(requestLogWhere(filters, scope), (log) => log.sessionId.neq(""));
}

export function parseSessionSort(input: unknown): LogSessionSort {
  const rec = asRecord(input);
  const by = SESSION_SORTS.find((key) => key === rec?.by);
  if (!by) return RECENT_FIRST;
  return { by, direction: rec?.direction === "asc" ? "asc" : "desc" };
}

function textOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sessionComparator(sort: LogSessionSort): (a: SessionGroup, b: SessionGroup) => number {
  const sign = sort.direction === "asc" ? 1 : -1;
  const lead = (group: SessionGroup): number =>
    sort.by === "cost" ? money(group.cost) : sort.by === "requests" ? group.requests : (group.lastAt?.getTime() ?? 0);
  return (a, b) =>
    sign * (lead(a) - lead(b)) ||
    (b.lastAt?.getTime() ?? 0) - (a.lastAt?.getTime() ?? 0) ||
    textOrder(a.sessionId, b.sessionId) ||
    textOrder(a.keyId, b.keyId) ||
    textOrder(a.userId, b.userId);
}

function sessionGroups(where: LogFilter) {
  return db.orm.public.RequestLog.where(where)
    .groupBy("sessionId", "keyId", "userId")
    .aggregate((aggregate) => ({
      requests: aggregate.count(),
      cost: aggregate.sum("cost"),
      promptTokens: aggregate.sum("promptTokens"),
      completionTokens: aggregate.sum("completionTokens"),
      cacheReadTokens: aggregate.sum("cacheReadTokens"),
      cacheWriteTokens: aggregate.sum("cacheWriteTokens"),
      startedAt: aggregate.min("createdAt"),
      lastAt: aggregate.max("createdAt"),
    }));
}

type SessionGroup = Awaited<ReturnType<typeof sessionGroups>>[number];

async function groupSessions(where: LogFilter, skip: number, take: number, sort: LogSessionSort = RECENT_FIRST): Promise<SessionGroup[]> {
  const groups = await sessionGroups(where);
  return groups.sort(sessionComparator(sort)).slice(skip, skip + take);
}

async function summarize(groups: SessionGroup[], where: LogFilter): Promise<LogSessionRow[]> {
  if (!groups.length) return [];
  const now = Date.now();
  const refs = groups.map(refOf);
  const sessionIds = [...new Set(refs.map((ref) => ref.sessionId))];
  const inPage = allOf(where, (log) => log.sessionId.in(sessionIds));
  const [mix, failures, accounts, firsts] = await Promise.all([
    db.orm.public.RequestLog.where(inPage)
      .groupBy("sessionId", "keyId", "userId", "model", "agent")
      .aggregate((aggregate) => ({ requests: aggregate.count() })),
    db.orm.public.RequestLog.where(allOf(inPage, failed))
      .groupBy("sessionId", "keyId", "userId")
      .aggregate((aggregate) => ({ requests: aggregate.count() })),
    db.orm.public.RequestLog.where(allOf(inPage, withAccount))
      .groupBy("sessionId", "keyId", "userId", "provider", "providerId")
      .aggregate((aggregate) => ({ requests: aggregate.count() })),
    db.orm.public.RequestLog.select("sessionId", "keyId", "userId", "memberId", "latencyMs")
      .where(where)
      .where((log, { fns }) =>
        fns.or(
          ...groups.map((group) =>
            fns.and(
              log.sessionId.eq(group.sessionId),
              log.keyId.eq(group.keyId),
              log.userId.eq(group.userId),
              log.createdAt.eq(group.startedAt ?? new Date(0)),
            ),
          ),
        ),
      )
      .all(),
  ]);
  const accountsBy = byKey(accounts);
  const switching = refs.filter((ref) => switchesPossible(accountsBy.get(sessionKey(ref)) ?? []));
  const [steps, labels] = await Promise.all([
    switching.length
      ? db.orm.public.RequestLog.select("sessionId", "keyId", "userId", "provider", "providerId")
          .where(allOf(where, withAccount, refsWhere(switching)))
          .orderBy([(log) => log.createdAt.asc(), (log) => log.id.asc()])
          .all()
      : [],
    requestLogLabels(firsts),
  ]);
  const mixBy = byKey(mix);
  const failuresBy = new Map(failures.map((row) => [sessionKey(row), row.requests]));
  const firstBy = new Map<string, (typeof firsts)[number]>();
  for (const row of firsts) {
    const key = sessionKey(row);
    const known = firstBy.get(key);
    if (!known || row.latencyMs > known.latencyMs) firstBy.set(key, row);
  }
  const stepsBy = byKey(steps);
  return groups.map((group) => {
    const ref = refOf(group);
    const key = sessionKey(ref);
    const first = firstBy.get(key);
    const lastAt = group.lastAt ?? new Date(0);
    const span = sessionSpan(group.startedAt ?? lastAt, first?.latencyMs ?? 0, lastAt);
    const counts = (mixBy.get(key) ?? []).map((row) => ({ model: row.model, agent: row.agent, requests: row.requests }));
    const memberId = first?.memberId ?? "";
    return {
      ...ref,
      keyLabel: labels.keys.get(ref.keyId) ?? "",
      userLabel: labels.users.get(ref.userId) ?? "",
      memberId,
      memberLabel: labels.members.get(memberId) ?? "",
      agent: leadingAgent(counts),
      active: now - lastAt.getTime() < ACTIVE_SESSION_MS,
      startedAt: span.startedAt.toISOString(),
      lastAt: lastAt.toISOString(),
      durationMs: span.durationMs,
      requests: group.requests,
      errors: failuresBy.get(key) ?? 0,
      promptTokens: group.promptTokens ?? 0,
      completionTokens: group.completionTokens ?? 0,
      cacheReadTokens: group.cacheReadTokens ?? 0,
      cacheWriteTokens: group.cacheWriteTokens ?? 0,
      cost: money(group.cost),
      models: sessionModels(counts),
      accounts: countPinnedAccounts(accountsBy.get(key) ?? []),
      accountSwitches: countAccountSwitches(stepsBy.get(key) ?? []),
    };
  });
}

export async function listSessions(
  scope: SpendScope,
  filters: LogFilterValues,
  skip: number,
  take: number,
  sort: LogSessionSort = RECENT_FIRST,
): Promise<LogSessionRow[]> {
  const where = sessionsWhere(filters, scope);
  return summarize(await groupSessions(where, skip, take, sort), where);
}

function countSessions(where: LogFilter) {
  return db.orm.public.RequestLog.where(where)
    .groupBy("sessionId", "keyId", "userId")
    .orderBy([(log) => log.sessionId.asc(), (log) => log.keyId.asc(), (log) => log.userId.asc()])
    .limit(SESSION_COUNT_CAP + 1)
    .aggregate((aggregate) => ({ requests: aggregate.count() }));
}

export async function loadLogSessions(input?: {
  page?: number;
  pageSize?: number;
  filters?: unknown;
  sort?: unknown;
}): Promise<LogSessionList> {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const scope = spendScope(session);
  const page = Math.max(1, Math.trunc(input?.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(10, Math.trunc(input?.pageSize ?? 25) || 25));
  const filters = parseLogFilters(input?.filters);
  const sort = parseSessionSort(input?.sort);
  const where = sessionsWhere(filters, scope);
  const [sessions, counted, sums, errors, active] = await Promise.all([
    listSessions(scope, filters, (page - 1) * pageSize, pageSize, sort),
    countSessions(where),
    db.orm.public.RequestLog.where(where).aggregate((aggregate) => ({
      requests: aggregate.count(),
      cost: aggregate.sum("cost"),
      promptTokens: aggregate.sum("promptTokens"),
      completionTokens: aggregate.sum("completionTokens"),
      cacheReadTokens: aggregate.sum("cacheReadTokens"),
    })),
    db.orm.public.RequestLog.where(allOf(where, failed)).aggregate((aggregate) => ({ requests: aggregate.count() })),
    countSessions(allOf(where, (log) => log.createdAt.gte(new Date(Date.now() - ACTIVE_SESSION_MS)))),
  ]);
  return {
    page,
    pageSize,
    total: Math.min(counted.length, SESSION_COUNT_CAP),
    capped: counted.length > SESSION_COUNT_CAP,
    sort,
    totals: {
      active: Math.min(active.length, SESSION_COUNT_CAP),
      requests: sums.requests,
      errors: errors.requests,
      cost: money(sums.cost),
      promptTokens: sums.promptTokens ?? 0,
      completionTokens: sums.completionTokens ?? 0,
      cacheReadTokens: sums.cacheReadTokens ?? 0,
    },
    sessions,
  };
}

function idText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return "";
  return typeof value === "string" && value.length <= max ? value : null;
}

export function parseSessionRef(input: unknown): LogSessionRef | null {
  const rec = asRecord(input);
  const sessionId = idText(rec?.sessionId, MAX_SESSION_ID);
  const keyId = idText(rec?.keyId, MAX_REF_ID);
  const userId = idText(rec?.userId, MAX_REF_ID);
  if (!sessionId || keyId === null || userId === null) return null;
  return { sessionId, keyId, userId };
}

async function accountNames(session: AuthenticatedSession, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length || companyOf(session) || !hasPerm(session.permissions, PERMISSIONS.PROVIDERS_READ)) return new Map();
  const rows = await db.orm.public.ProviderConnection.select("id", "name").where((provider) => provider.id.in(ids)).all();
  return new Map(rows.map((row) => [row.id, row.name]));
}

function accountOrder(steps: (AccountStep & { id: string })[]): Map<string, LogSessionAccount & { id: string }> {
  const order = new Map<string, LogSessionAccount & { id: string }>();
  for (const step of steps) {
    if (!step.providerId) continue;
    const known = order.get(step.providerId);
    if (known) known.requests++;
    else order.set(step.providerId, { id: step.providerId, index: order.size + 1, label: "", provider: step.provider, requests: 1 });
  }
  return order;
}

export async function loadLogSession(input: { ref: unknown; page?: number }): Promise<LogSessionDetail> {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const ref = parseSessionRef(input?.ref);
  if (!ref) throw new Error("VALIDATION");
  const where = allOf(scopeWhere(spendScope(session)), refsWhere([ref]));
  const [groups, steps] = await Promise.all([
    groupSessions(where, 0, 1),
    db.orm.public.RequestLog.select("id", "provider", "providerId")
      .where(where)
      .orderBy([(log) => log.createdAt.asc(), (log) => log.id.asc()])
      .all(),
  ]);
  if (!groups.length || !steps.length) throw new Error("NOT_FOUND");
  const pages = Math.max(1, Math.ceil(steps.length / TIMELINE_PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Math.trunc(input?.page ?? 1) || 1));
  const start = (page - 1) * TIMELINE_PAGE_SIZE;
  const shown = steps.slice(start, start + TIMELINE_PAGE_SIZE);
  const flags = accountSwitchFlags(steps);
  const order = accountOrder(steps);
  const [[summary], rows, names] = await Promise.all([
    summarize(groups, where),
    db.orm.public.RequestLog.include("contents", (contents) => contents.select("logId").limit(1))
      .where(allOf(where, (log) => log.id.in(shown.map((step) => step.id))))
      .all(),
    accountNames(session, [...order.keys()]),
  ]);
  const labels = await requestLogLabels(rows);
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const startedAt = new Date(summary.startedAt).getTime();
  return {
    session: summary,
    accounts: [...order.values()].map(({ id, ...account }) => ({ ...account, label: names.get(id) ?? "" })),
    page,
    pageSize: TIMELINE_PAGE_SIZE,
    total: steps.length,
    requests: shown.flatMap((step, index) => {
      const row = rowsById.get(step.id);
      if (!row) return [];
      return [
        {
          ...requestLogRow(row, labels),
          provider: row.provider,
          account: order.get(row.providerId)?.index ?? 0,
          accountSwitch: flags[start + index] ?? false,
          offsetMs: Math.max(0, row.createdAt.getTime() - startedAt),
        },
      ];
    }),
  };
}

export async function loadLogSessionChat(input: { ref: unknown }): Promise<LogSessionChat> {
  const session = await requirePermission(PERMISSIONS.SPEND_READ);
  const ref = parseSessionRef(input?.ref);
  if (!ref) throw new Error("VALIDATION");
  const where = allOf(scopeWhere(spendScope(session)), refsWhere([ref]), (log) => log.contents.some());
  const canViewContent = hasPerm(session.permissions, PERMISSIONS.LOGS_CONTENT);
  const [counted, newest] = await Promise.all([
    db.orm.public.RequestLog.where(where).aggregate((aggregate) => ({ total: aggregate.count() })),
    canViewContent
      ? db.orm.public.RequestLog.select("id")
          .where(where)
          .orderBy([(log) => log.createdAt.desc(), (log) => log.id.desc()])
          .limit(CHAT_REQUEST_LIMIT)
          .all()
      : [],
  ]);
  const total = counted.total;
  const ids = newest.map((row) => row.id).reverse();
  const builder = new SessionChatBuilder();
  for (let start = 0; start < ids.length; start += CHAT_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + CHAT_CHUNK_SIZE);
    const rows = await db.orm.public.RequestLog.include("contents", (contents) => contents.limit(1))
      .where(allOf(where, (log) => log.id.in(chunk)))
      .orderBy([(log) => log.createdAt.asc(), (log) => log.id.asc()])
      .all();
    for (const row of rows) {
      const content = row.contents[0];
      if (!content) continue;
      builder.add({
        request: {
          id: row.id,
          createdAt: row.createdAt.toISOString(),
          model: row.model,
          status: row.status,
          outcome: row.outcome,
          latencyMs: row.latencyMs,
          promptTokens: row.promptTokens,
          completionTokens: row.completionTokens,
          cacheReadTokens: row.cacheReadTokens,
          cost: money(row.cost),
          error: row.error,
        },
        input: requestTranscript(content.request),
        output: responseTranscript(content.response),
      });
    }
  }
  const threads = builder.threads();
  const mainId = threads.find((thread) => thread.kind === "main")?.id ?? null;
  return { canViewContent, threads, mainId, total, scanned: ids.length };
}
