import "server-only";

import db from "@/lib/db/prisma";
import { fireAlert } from "@/lib/alerts/notify";
import {
  answeredRequests,
  anomalyLookbackDays,
  daysUntil,
  DEFAULT_KEY_EXPIRY_WARNING_DAYS,
  errorRate,
  errorRateMessage,
  expiryWindow,
  historyDays,
  isErrorRateSpike,
  isSpendAnomaly,
  LATENCY_BASELINE_TTL_MS,
  latencyBaselineWindow,
  latencyMessage,
  latencySpike,
  nextAnomalyState,
  nextIncidentState,
  recentHour,
  sameHourWindows,
  sameState,
  spendAnomalyRule,
  trafficAlertRule,
  trafficScopes,
  trafficWindow,
  usd,
} from "@/lib/alerts/rules";
import { getAlertState, getEnterprise, saveAlertState } from "@/lib/settings/enterprise";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { within } from "@/lib/usage/bounds";
import { p95Latency, requestLogCount, type RequestLogFilter } from "@/lib/usage/usage-totals";
import { CLIENT_CLOSED_STATUS } from "@/lib/gateway/errors";
import { money } from "@/lib/utils/money";
import type { AlertStateKind, TrafficAlertRule, TrafficScope, WebhookEvent } from "@/types/alerts";
import type { NotificationParams } from "@/types/notifications";

function spendBy<K extends "keyId" | "projectId">(rows: ({ cost: string | null } & Record<K, string>)[], field: K) {
  return new Map(rows.map((row) => [row[field], money(row.cost ?? 0)]));
}

async function recentSpend(now: Date, minCost: number) {
  const createdAt = recentHour(now);
  const [keys, projects] = await Promise.all([
    db.orm.public.SpendEvent.where((event, { fns }) => fns.and(event.keyId.neq(""), ...within(event.createdAt, createdAt)))
      .groupBy("keyId")
      .aggregate((aggregate) => ({ cost: aggregate.sum("cost") })),
    db.orm.public.SpendEvent.where((event, { fns }) => fns.and(event.projectId.neq(""), ...within(event.createdAt, createdAt)))
      .groupBy("projectId")
      .aggregate((aggregate) => ({ cost: aggregate.sum("cost") })),
  ]);
  const above = (spend: Map<string, number>) => new Map([...spend].filter(([, cost]) => cost >= minCost));
  return { keys: above(spendBy(keys, "keyId")), projects: above(spendBy(projects, "projectId")) };
}

async function usualSpend(now: Date, days: number, keyIds: string[], projectIds: string[]) {
  const windows = sameHourWindows(now, days);
  const [keys, projects] = await Promise.all([
    keyIds.length
      ? db.orm.public.SpendEvent.where((event, { fns }) =>
          fns.and(event.keyId.in(keyIds), fns.or(...windows.map((window) => fns.and(...within(event.createdAt, window))))),
        )
          .groupBy("keyId")
          .aggregate((aggregate) => ({ cost: aggregate.sum("cost") }))
      : [],
    projectIds.length
      ? db.orm.public.SpendEvent.where((event, { fns }) =>
          fns.and(event.projectId.in(projectIds), fns.or(...windows.map((window) => fns.and(...within(event.createdAt, window))))),
        )
          .groupBy("projectId")
          .aggregate((aggregate) => ({ cost: aggregate.sum("cost") }))
      : [],
  ]);
  return { keys: spendBy(keys, "keyId"), projects: spendBy(projects, "projectId") };
}

export async function runSpendAnomalyAlerts(now = new Date()): Promise<number> {
  const enterprise = await getEnterprise();
  const rule = spendAnomalyRule(enterprise);
  const lookback = anomalyLookbackDays(enterprise.spend_retention_days ?? 0);
  const previous = await getAlertState("spend_anomaly");
  if (!rule.factor || !lookback) {
    if (Object.keys(previous).length) await saveAlertState("spend_anomaly", {});
    return 0;
  }
  const recent = await recentSpend(now, rule.minCost);
  const keyIds = [...recent.keys.keys()];
  const projectIds = [...recent.projects.keys()];
  const [keys, projects, usual] = await Promise.all([
    keyIds.length
      ? db.orm.public.VirtualKey.where((key) => key.id.in(keyIds))
          .select("id", "keyAlias", "prefix", "createdAt", "userId", "orgId")
          .all()
      : [],
    projectIds.length
      ? db.orm.public.Project.where((project) => project.id.in(projectIds))
          .select("id", "alias", "createdAt", "orgId")
          .all()
      : [],
    usualSpend(now, lookback, keyIds, projectIds),
  ]);
  const entities = [
    ...keys.map((k) => ({
      kind: "key",
      id: k.id,
      alias: k.keyAlias || k.prefix,
      createdAt: k.createdAt,
      ownerId: k.userId,
      orgId: k.orgId,
      spend: recent.keys.get(k.id) ?? 0,
      total: usual.keys.get(k.id) ?? 0,
    })),
    ...projects.map((p) => ({
      kind: "project",
      id: p.id,
      alias: p.alias,
      createdAt: p.createdAt,
      ownerId: null,
      orgId: p.orgId,
      spend: recent.projects.get(p.id) ?? 0,
      total: usual.projects.get(p.id) ?? 0,
    })),
  ].flatMap((entity) => {
    const days = historyDays(entity.createdAt, now, lookback);
    if (!days) return [];
    const hourly = entity.total / days;
    if (!isSpendAnomaly(entity.spend, hourly, rule)) return [];
    return [{ ...entity, stateKey: `${entity.kind}:${entity.id}`, days, usual: hourly }];
  });
  const { state, fire } = nextAnomalyState(
    previous,
    entities.map((entity) => entity.stateKey),
    now,
  );
  let fired = 0;
  for (const entity of entities) {
    if (!fire.includes(entity.stateKey)) continue;
    await fireAlert(
      "spend_anomaly",
      `${entity.kind} ${entity.alias} spent ${usd(entity.spend)} in the last hour; the same hour averaged ${usd(entity.usual)} over the previous ${entity.days} ${entity.days === 1 ? "day" : "days"}`,
      {
        type: "spend_anomaly",
        params: { entityKind: entity.kind, alias: entity.alias, spend: entity.spend, usual: entity.usual },
        target: { kind: entity.kind === "key" ? "key" : "project", id: entity.id },
        audience: {
          kind: "permission",
          permission: PERMISSIONS.SPEND_READ_ALL,
          orgId: entity.orgId,
          owners: entity.ownerId ? [entity.ownerId] : [],
        },
        dedupeKey: `spend_anomaly:${entity.stateKey}:${now.toISOString().slice(0, 13)}`,
      },
    );
    await db.orm.public.GatewayAuditLog.create({
      actor: "worker",
      action: "spend_anomaly",
      objectType: entity.kind,
      objectId: entity.id,
      afterJson: JSON.stringify({
        spend: entity.spend,
        usual: entity.usual,
        days: entity.days,
        factor: rule.factor,
      }),
    });
    fired += 1;
  }
  if (!sameState(previous, state)) await saveAlertState("spend_anomaly", state);
  return fired;
}

export async function runKeyExpiryAlerts(now = new Date()): Promise<number> {
  const enterprise = await getEnterprise();
  const days = enterprise.key_expiry_warning_days ?? DEFAULT_KEY_EXPIRY_WARNING_DAYS;
  const previous = await getAlertState("key_expiry");
  const keys = days
    ? await db.orm.public.VirtualKey.where((key, { fns }) => fns.and(key.blocked.eq(false), ...within(key.expiresAt, expiryWindow(now, days))))
        .select("id", "keyAlias", "prefix", "expiresAt", "userId", "orgId")
        .all()
    : [];
  const state: Record<string, string> = {};
  let fired = 0;
  for (const key of keys) {
    if (!key.expiresAt) continue;
    const stamp = key.expiresAt.toISOString();
    state[key.id] = stamp;
    if (previous[key.id] === stamp) continue;
    const left = daysUntil(key.expiresAt, now);
    await fireAlert(
      "key_expiring",
      `key ${key.keyAlias || key.prefix} expires at ${stamp} (in ${left} ${left === 1 ? "day" : "days"})`,
      {
        type: "key_expiring",
        params: { alias: key.keyAlias || key.prefix, expiresAt: stamp, days: left },
        target: { kind: "key", id: key.id },
        audience: {
          kind: "permission",
          permission: PERMISSIONS.KEYS_READ_ALL,
          orgId: key.orgId,
          owners: key.userId ? [key.userId] : [],
        },
        dedupeKey: `key_expiring:${key.id}:${stamp}`,
      },
    );
    await db.orm.public.GatewayAuditLog.create({
      actor: "worker",
      action: "key_expiry_alert",
      objectType: "key",
      objectId: key.id,
      afterJson: JSON.stringify({ expiresAt: stamp, days: left }),
    });
    fired += 1;
  }
  if (!sameState(previous, state)) await saveAlertState("key_expiry", state);
  return fired;
}

async function windowTraffic(now: Date, rule: TrafficAlertRule): Promise<TrafficScope[]> {
  const rows = await db.orm.public.RequestLog.where((log, { fns }) => fns.and(...within(log.createdAt, trafficWindow(now, rule.windowMinutes))))
    .groupBy("model", "status")
    .aggregate((aggregate) => ({ count: aggregate.count() }));
  return trafficScopes(rows.map((row) => ({ model: row.model, status: row.status, count: row.count })));
}

async function settleIncidents<T extends { scope: TrafficScope }>(
  kind: AlertStateKind,
  event: WebhookEvent,
  now: Date,
  incidents: T[],
  notify: (incident: T) => { message: string; details: Record<string, unknown>; params: NotificationParams },
): Promise<number> {
  const previous = await getAlertState(kind);
  const { state, fire } = nextIncidentState(
    previous,
    incidents.map((incident) => incident.scope.id),
    now,
  );
  let fired = 0;
  for (const incident of incidents) {
    if (!fire.includes(incident.scope.id)) continue;
    const { message, details, params } = notify(incident);
    const model = incident.scope.model;
    await fireAlert(event, message, {
      type: event,
      params: { scope: model || "all", ...params },
      target: { kind: "logs", id: "", ...(model ? { params: { model } } : {}) },
      audience: { kind: "permission", permission: PERMISSIONS.SPEND_READ_ALL, orgId: null, platformOnly: true },
      dedupeKey: `${event}:${incident.scope.id}:${now.toISOString().slice(0, 16)}`,
    });
    await db.orm.public.GatewayAuditLog.create({
      actor: "worker",
      action: event,
      objectType: incident.scope.model ? "model" : "gateway",
      objectId: incident.scope.model || incident.scope.id,
      afterJson: JSON.stringify(details),
    });
    fired += 1;
  }
  if (!sameState(previous, state)) await saveAlertState(kind, state);
  return fired;
}

export async function runErrorRateAlerts(now = new Date()): Promise<number> {
  const rule = trafficAlertRule(await getEnterprise());
  const scopes = rule.errorRatePercent > 0 ? await windowTraffic(now, rule) : [];
  const incidents = scopes.flatMap((scope) => {
    const rate = errorRate(scope.counts);
    return isErrorRateSpike(rate, rule) ? [{ scope, rate }] : [];
  });
  return settleIncidents("error_rate", "error_rate_spike", now, incidents, ({ scope, rate }) => ({
    message: errorRateMessage(scope.model, rate, rule),
    params: { ratePct: Math.round(rate.percent * 10) / 10, requests: rate.requests },
    details: {
      requests: rate.requests,
      errors: rate.errors,
      percent: rate.percent,
      threshold: rule.errorRatePercent,
      windowMinutes: rule.windowMinutes,
    },
  }));
}

const latencyBaselines = new Map<string, { at: number; p95: number }>();

function latencyWhere(scope: TrafficScope, createdAt: RequestLogFilter["createdAt"]): RequestLogFilter {
  return { createdAt, excludeStatus: CLIENT_CLOSED_STATUS, match: scope.model ? [{ model: scope.model }] : [] };
}

async function latencyBaseline(scope: TrafficScope, now: Date, rule: TrafficAlertRule): Promise<number> {
  const key = `${scope.id}|${rule.windowMinutes}|${rule.minRequests}`;
  const cached = latencyBaselines.get(key);
  if (cached && now.getTime() - cached.at < LATENCY_BASELINE_TTL_MS) return cached.p95;
  const where = latencyWhere(scope, latencyBaselineWindow(now, rule.windowMinutes));
  const requests = await requestLogCount(where);
  const p95 = requests >= rule.minRequests ? await p95Latency(where) : 0;
  for (const [id, entry] of latencyBaselines) {
    if (now.getTime() - entry.at >= LATENCY_BASELINE_TTL_MS) latencyBaselines.delete(id);
  }
  latencyBaselines.set(key, { at: now.getTime(), p95 });
  return p95;
}

export async function runLatencyAlerts(now = new Date()): Promise<number> {
  const rule = trafficAlertRule(await getEnterprise());
  const enabled = rule.latencyP95Ms > 0 || rule.latencyFactor > 0;
  const scopes = enabled ? await windowTraffic(now, rule) : [];
  const incidents = [];
  for (const scope of scopes) {
    const requests = answeredRequests(scope.counts);
    if (requests < rule.minRequests) continue;
    const p95 = await p95Latency(latencyWhere(scope, trafficWindow(now, rule.windowMinutes)));
    const baseline = rule.latencyFactor > 0 ? await latencyBaseline(scope, now, rule) : 0;
    const spike = latencySpike(p95, baseline, rule);
    if (spike.absolute || spike.relative) incidents.push({ scope, latency: { p95, baseline, requests }, spike });
  }
  return settleIncidents("latency", "latency_spike", now, incidents, ({ scope, latency, spike }) => ({
    message: latencyMessage(scope.model, latency, spike, rule),
    params: { p95Ms: Math.round(latency.p95), baselineMs: Math.round(latency.baseline) },
    details: {
      ...latency,
      threshold: rule.latencyP95Ms,
      factor: rule.latencyFactor,
      windowMinutes: rule.windowMinutes,
    },
  }));
}
