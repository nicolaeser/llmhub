import "server-only";

import db from "@/lib/db/prisma";
import { arrays } from "@/lib/db/sql";
import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, spendScope } from "@/lib/auth/scope";
import { asStringArray } from "@/lib/gateway/core";
import { CLIENT_CLOSED_STATUS } from "@/lib/gateway/errors";
import { getEnterprise } from "@/lib/settings/enterprise";
import { utcDay, within } from "@/lib/usage/bounds";
import { labelKey, labelRecord, labelsOf, labelValue, storedLabel } from "@/lib/usage/labels";
import {
  EXPLORER_BREAKDOWN_GROUPS,
  EXPLORER_CHART_TOP,
  EXPLORER_DIMENSIONS,
  EXPLORER_METRICS,
  EXPLORER_OTHER_ID,
  EXPLORER_RANGES,
  isLogDimension,
  labelKeyOfGroup,
  LOG_DIMENSIONS,
  parseExplorerGroupBy,
  parseExplorerMetric,
} from "@/lib/usage/usage-query";
import {
  labelBreakdown,
  sliceName,
  SYSTEM_SLICE,
  UNASSIGNED_SLICE,
  usageDays,
} from "@/lib/usage/usage-stats";
import {
  usageLabelKeys,
  usageLabelSlices,
  usageLabelValues,
  usageNames,
  usageSlices,
  type UsageMatch,
} from "@/lib/usage/usage-totals";
import { money } from "@/lib/utils/money";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  CostExplorerPayload,
  ExplorerDimension,
  ExplorerGroupBy,
  ExplorerMetric,
  ExplorerRow,
  ExplorerSeriesKey,
  ExplorerSeriesMode,
  ExplorerSeriesPoint,
  ExplorerSource,
  ExplorerTotals,
  UsageSlice,
} from "@/types/usage";

export {
  EXPLORER_CHART_TOP,
  EXPLORER_DIMENSIONS,
  EXPLORER_METRICS,
  EXPLORER_OTHER_ID,
  EXPLORER_RANGES,
  isLogDimension,
  labelKeyOfGroup,
  LOG_DIMENSIONS,
  parseExplorerGroupBy,
  parseExplorerMetric,
};
export type { ExplorerDimension, ExplorerGroupBy, ExplorerMetric };

export const EXPLORER_LOG_ROW_CAP = 50_000;

export type ExplorerRecord = UsageSlice & {
  providerId?: string;
  provider?: string;
  endpoint?: string;
  agent?: string;
  labels?: Record<string, string>;
};

export type CostExplorerInput = {
  days?: number;
  model?: string;
  teamId?: string;
  orgId?: string;
  projectId?: string;
  memberId?: string;
  keyId?: string;
  userId?: string;
  labelKey?: string;
  labelValue?: string;
  groupBy?: string;
  breakdownBy?: string | null;
  metric?: string;
};

type Accumulator = {
  id: string;
  label: string;
  cost: number;
  requests: number;
  errors: number;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheSavings: number;
};

type MatchField<C> = { eq(value: string): C };

function matching<C>(row: Record<keyof UsageMatch, MatchField<C>>, match: UsageMatch[]): C[] {
  return match.flatMap((entry) =>
    (Object.entries(entry) as [keyof UsageMatch, string | undefined][]).flatMap(([field, value]) =>
      value === undefined ? [] : [row[field].eq(value)],
    ),
  );
}

export function explorerMetricValue(
  row: Pick<ExplorerRow, "cost" | "requests" | "tokens" | "errors" | "cacheSavings">,
  metric: ExplorerMetric,
): number {
  if (metric === "requests") return row.requests;
  if (metric === "tokens") return row.tokens;
  if (metric === "errors") return row.errors;
  if (metric === "cacheSavings") return row.cacheSavings;
  return row.cost;
}

function recordMetricValue(record: ExplorerRecord, metric: ExplorerMetric): number {
  if (metric === "requests") return record.requests;
  if (metric === "tokens") return record.promptTokens + record.completionTokens;
  if (metric === "errors") return record.errors;
  if (metric === "cacheSavings") return record.cacheSavings;
  return record.cost;
}

function entityLabel(id: string, names: Record<string, string>): string {
  if (!id || id === SYSTEM_SLICE || id === UNASSIGNED_SLICE) return "";
  return names[id] ?? id;
}

function dimensionEntry(
  record: ExplorerRecord,
  dimension: ExplorerGroupBy,
  names: Record<string, string>,
): { id: string; label: string } {
  const key = labelKeyOfGroup(dimension);
  if (key) {
    const value = record.labels ? (record.labels[key] ?? "") : (record.label ?? "");
    return { id: value, label: value };
  }
  switch (dimension) {
    case "model":
      return { id: record.model, label: record.model };
    case "org": {
      const id = sliceName(record, "orgId");
      return { id, label: entityLabel(id, names) };
    }
    case "team": {
      const id = sliceName(record, "teamId");
      return { id, label: entityLabel(id, names) };
    }
    case "project": {
      const id = sliceName(record, "projectId");
      return { id, label: entityLabel(id, names) };
    }
    case "member": {
      const id = sliceName(record, "memberId");
      return { id, label: entityLabel(id, names) };
    }
    case "key": {
      const id = sliceName(record, "keyId");
      return { id, label: entityLabel(id, names) };
    }
    case "user": {
      const id = sliceName(record, "userId");
      return { id, label: entityLabel(id, names) };
    }
    case "provider": {
      if (record.providerId) {
        return {
          id: record.providerId,
          label: names[record.providerId] || record.provider || record.providerId,
        };
      }
      const value = record.provider ?? "";
      return { id: value, label: value };
    }
    case "endpoint": {
      const value = record.endpoint ?? "";
      return { id: value, label: value };
    }
    case "agent": {
      const value = record.agent ?? "";
      return { id: value, label: value };
    }
    default:
      return { id: "", label: "" };
  }
}

function addRecord(target: Accumulator, record: ExplorerRecord): void {
  const tokens = record.promptTokens + record.completionTokens;
  target.cost += record.cost;
  target.requests += record.requests;
  target.errors += record.errors;
  target.tokens += tokens;
  target.promptTokens += record.promptTokens;
  target.completionTokens += record.completionTokens;
  target.cacheReadTokens += record.cacheReadTokens;
  target.cacheSavings += record.cacheSavings;
}

function emptyAccumulator(id: string, label: string): Accumulator {
  return {
    id,
    label,
    cost: 0,
    requests: 0,
    errors: 0,
    tokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheSavings: 0,
  };
}

function compareRows(a: ExplorerRow, b: ExplorerRow, metric: ExplorerMetric): number {
  return (
    explorerMetricValue(b, metric) - explorerMetricValue(a, metric) ||
    b.cost - a.cost ||
    b.requests - a.requests ||
    a.id.localeCompare(b.id)
  );
}

function toExplorerRow(item: Accumulator, totalMetric: number, metric: ExplorerMetric): ExplorerRow {
  const value = explorerMetricValue(item, metric);
  return {
    ...item,
    share: totalMetric > 0 ? value / totalMetric : 0,
  };
}

export function aggregateCostExplorer(
  records: ExplorerRecord[],
  options: {
    groupBy: ExplorerGroupBy;
    breakdownBy: ExplorerGroupBy | null;
    metric: ExplorerMetric;
    days: string[];
    names?: Record<string, string>;
  },
): {
  totals: ExplorerTotals;
  rows: ExplorerRow[];
  seriesMode: ExplorerSeriesMode;
  seriesKeys: ExplorerSeriesKey[];
  series: ExplorerSeriesPoint[];
} {
  const names = options.names ?? {};
  const { groupBy, breakdownBy, metric } = options;
  const totals: ExplorerTotals = {
    cost: 0,
    requests: 0,
    errors: 0,
    tokens: 0,
    cacheSavings: 0,
  };
  const primaryMap = new Map<string, Accumulator>();
  const childMap = new Map<string, Map<string, Accumulator>>();

  for (const record of records) {
    const tokens = record.promptTokens + record.completionTokens;
    totals.cost += record.cost;
    totals.requests += record.requests;
    totals.errors += record.errors;
    totals.tokens += tokens;
    totals.cacheSavings += record.cacheSavings;

    const primary = dimensionEntry(record, groupBy, names);
    let bucket = primaryMap.get(primary.id);
    if (!bucket) {
      bucket = emptyAccumulator(primary.id, primary.label);
      primaryMap.set(primary.id, bucket);
    } else if (!bucket.label && primary.label) {
      bucket.label = primary.label;
    }
    addRecord(bucket, record);

    if (breakdownBy) {
      let children = childMap.get(primary.id);
      if (!children) {
        children = new Map<string, Accumulator>();
        childMap.set(primary.id, children);
      }
      const secondary = dimensionEntry(record, breakdownBy, names);
      let child = children.get(secondary.id);
      if (!child) {
        child = emptyAccumulator(secondary.id, secondary.label);
        children.set(secondary.id, child);
      } else if (!child.label && secondary.label) {
        child.label = secondary.label;
      }
      addRecord(child, record);
    }
  }

  const totalMetric = explorerMetricValue(totals, metric);
  const rows: ExplorerRow[] = [...primaryMap.values()]
    .map((item) => {
      const row = toExplorerRow(item, totalMetric, metric);
      if (breakdownBy) {
        const parentMetric = explorerMetricValue(row, metric);
        const children = [...(childMap.get(item.id)?.values() ?? [])]
          .map((child) => toExplorerRow(child, parentMetric, metric))
          .sort((a, b) => compareRows(a, b, metric));
        row.children = children;
      }
      return row;
    })
    .sort((a, b) => compareRows(a, b, metric));

  if (breakdownBy) {
    const topGroups = rows.slice(0, EXPLORER_BREAKDOWN_GROUPS);
    const secondaryTotals = new Map<string, { id: string; label: string; value: number }>();
    for (const group of topGroups) {
      for (const child of group.children ?? []) {
        const existing = secondaryTotals.get(child.id);
        const value = explorerMetricValue(child, metric);
        if (existing) {
          existing.value += value;
          if (!existing.label && child.label) existing.label = child.label;
        } else {
          secondaryTotals.set(child.id, { id: child.id, label: child.label, value });
        }
      }
    }
    const rankedSecondary = [...secondaryTotals.values()].sort(
      (a, b) => b.value - a.value || a.id.localeCompare(b.id),
    );
    const topSecondary = rankedSecondary.slice(0, EXPLORER_CHART_TOP);
    const topSecondaryIds = new Set(topSecondary.map((item) => item.id));
    const hasOther = rankedSecondary.length > EXPLORER_CHART_TOP;
    const seriesKeys: ExplorerSeriesKey[] = [
      ...topSecondary.map(({ id, label }) => ({ id, label })),
      ...(hasOther ? [{ id: EXPLORER_OTHER_ID, label: "" }] : []),
    ];
    const series: ExplorerSeriesPoint[] = topGroups.map((group) => {
      const values = Object.fromEntries(seriesKeys.map((key) => [key.id, 0]));
      for (const child of group.children ?? []) {
        const targetKey = topSecondaryIds.has(child.id) ? child.id : EXPLORER_OTHER_ID;
        if (targetKey in values) values[targetKey] += explorerMetricValue(child, metric);
      }
      return {
        key: group.id,
        label: group.label,
        values,
        total: explorerMetricValue(group, metric),
      };
    });
    return { totals, rows, seriesMode: "breakdown", seriesKeys, series };
  }

  const topPrimary = rows.slice(0, EXPLORER_CHART_TOP);
  const topPrimaryIds = new Set(topPrimary.map((row) => row.id));
  const hasOther = rows.length > EXPLORER_CHART_TOP;
  const seriesKeys: ExplorerSeriesKey[] = [
    ...topPrimary.map(({ id, label }) => ({ id, label })),
    ...(hasOther ? [{ id: EXPLORER_OTHER_ID, label: "" }] : []),
  ];
  const dayBuckets = new Map<string, Record<string, number>>(
    options.days.map((day) => [day, Object.fromEntries(seriesKeys.map((key) => [key.id, 0]))]),
  );
  for (const record of records) {
    const bucket = dayBuckets.get(record.day);
    if (!bucket) continue;
    const primary = dimensionEntry(record, groupBy, names);
    const targetKey = topPrimaryIds.has(primary.id) ? primary.id : EXPLORER_OTHER_ID;
    if (targetKey in bucket) bucket[targetKey] += recordMetricValue(record, metric);
  }
  const series: ExplorerSeriesPoint[] = [...dayBuckets.entries()].map(([day, values]) => ({
    key: day,
    label: day,
    values,
    total: Object.values(values).reduce((sum, value) => sum + value, 0),
  }));
  return { totals, rows, seriesMode: "daily", seriesKeys, series };
}

async function resolveProviderNames(records: ExplorerRecord[], companyView: boolean): Promise<Record<string, string>> {
  if (companyView) return {};
  const ids = [...new Set(records.map((record) => record.providerId ?? "").filter(Boolean))];
  if (!ids.length) return {};
  const rows = await db.orm.public.ProviderConnection.where((row) => row.id.in(ids))
    .select("id", "name", "kind")
    .all();
  return Object.fromEntries(rows.map((row) => [row.id, row.name || row.kind]));
}

async function configuredLabelKeys(company: string | null): Promise<string[]> {
  const [enterprise, org] = await Promise.all([
    getEnterprise(),
    company
      ? db.orm.public.Organization.where({ id: company }).select("labelKeys").first()
      : Promise.resolve(null),
  ]);
  return [...(enterprise.label_keys ?? []), ...asStringArray(org?.labelKeys)];
}

export async function loadCostExplorer(input?: CostExplorerInput): Promise<CostExplorerPayload> {
  return loadCostExplorerFor(await requirePermission(PERMISSIONS.SPEND_READ), input);
}

export async function loadCostExplorerFor(
  session: AuthenticatedSession,
  input: CostExplorerInput = {},
): Promise<CostExplorerPayload> {
  const company = companyOf(session);
  const companyView = Boolean(company);
  const availableDimensions: ExplorerDimension[] = companyView
    ? EXPLORER_DIMENSIONS.filter((dimension) => dimension !== "org")
    : [...EXPLORER_DIMENSIONS];

  const text = (value: string | undefined) => (value ?? "").trim();
  const days = Math.min(366, Math.max(1, Math.trunc(input.days ?? 14) || 14));
  const model = text(input.model);
  const teamId = text(input.teamId);
  const orgId = text(input.orgId);
  const projectId = text(input.projectId);
  const memberId = text(input.memberId);
  const keyId = text(input.keyId);
  const userId = text(input.userId);
  const filterLabelKey = labelKey(input.labelKey) ?? "";
  const filterLabelValue = filterLabelKey ? (labelValue(input.labelValue) ?? "") : "";

  const parsedGroup = parseExplorerGroupBy(input.groupBy) ?? "model";
  const groupBy: ExplorerGroupBy = companyView && parsedGroup === "org" ? "model" : parsedGroup;
  const parsedBreakdown = parseExplorerGroupBy(input.breakdownBy);
  const breakdownBy: ExplorerGroupBy | null =
    parsedBreakdown && parsedBreakdown !== groupBy && !(companyView && parsedBreakdown === "org")
      ? parsedBreakdown
      : null;
  const metric: ExplorerMetric = parseExplorerMetric(input.metric) ?? "cost";

  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const since = new Date(today - (days - 1) * 86400000);
  const day = { gte: utcDay(since) };
  const requested: UsageMatch = {
    ...(model ? { model } : {}),
    ...(teamId ? { teamId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(memberId ? { memberId } : {}),
    ...(keyId ? { keyId } : {}),
    ...(userId ? { userId } : {}),
  };
  const match = [requested, spendScope(session)];

  const primaryLabel = labelKeyOfGroup(groupBy);
  const secondaryLabel = labelKeyOfGroup(breakdownBy);
  const neededLabelKeys = new Set(
    [primaryLabel, secondaryLabel, ...(filterLabelValue ? [filterLabelKey] : [])].filter(Boolean),
  );
  const source: ExplorerSource =
    isLogDimension(groupBy) || isLogDimension(breakdownBy) || neededLabelKeys.size > 1 ? "logs" : "rollup";

  let records: ExplorerRecord[] = [];
  let truncated = false;

  const [recordedLabelKeys, allowedKeys, labelValues] = await Promise.all([
    usageLabelKeys({ match, day }),
    configuredLabelKeys(company),
    filterLabelKey ? usageLabelValues({ match, day, label: filterLabelKey }) : Promise.resolve([]),
  ]);

  if (source === "logs") {
    const rawLogs = await db.orm.public.RequestLog.where((row, { fns }) =>
      fns.and(
        ...within(row.createdAt, { gte: since }),
        ...matching(row, match),
        ...(filterLabelValue
          ? [arrays.has(fns, row.labels, storedLabel({ key: filterLabelKey, value: filterLabelValue }))]
          : []),
      ),
    )
      .orderBy((row) => row.createdAt.desc())
      .limit(EXPLORER_LOG_ROW_CAP + 1)
      .select(
        "createdAt",
        "keyId",
        "userId",
        "teamId",
        "orgId",
        "projectId",
        "memberId",
        "model",
        "endpoint",
        "provider",
        "providerId",
        "agent",
        "labels",
        "status",
        "promptTokens",
        "completionTokens",
        "cacheReadTokens",
        "cacheWriteTokens",
        "cost",
      )
      .all();
    truncated = rawLogs.length > EXPLORER_LOG_ROW_CAP;
    const bounded = truncated ? rawLogs.slice(0, EXPLORER_LOG_ROW_CAP) : rawLogs;
    records = bounded.map((row) => {
      const createdAt = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
      const failed = row.status >= 400 && row.status !== CLIENT_CLOSED_STATUS ? 1 : 0;
      const limited = row.status === 429 ? 1 : 0;
      return {
        day: utcDay(createdAt),
        keyId: row.keyId,
        teamId: row.teamId,
        orgId: row.orgId,
        projectId: row.projectId,
        memberId: row.memberId,
        userId: row.userId,
        model: row.model,
        providerId: companyView ? "" : row.providerId,
        provider: row.provider,
        endpoint: row.endpoint,
        agent: row.agent,
        labels: labelRecord(labelsOf(asStringArray(row.labels))),
        requests: 1,
        errors: failed,
        rateLimited: limited,
        latencyMs: 0,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        cacheReadTokens: row.cacheReadTokens,
        cacheWriteTokens: row.cacheWriteTokens,
        cost: money(row.cost),
        cacheSavings: 0,
      };
    });
  } else {
    const activeLabel = primaryLabel || secondaryLabel || (filterLabelValue ? filterLabelKey : "");
    if (!activeLabel) {
      records = await usageSlices({ match, day });
    } else if (filterLabelValue) {
      records = await usageLabelSlices({ match, day, label: activeLabel, value: filterLabelValue });
    } else {
      const [daily, labeled] = await Promise.all([
        usageSlices({ match, day }),
        usageLabelSlices({ match, day, label: activeLabel }),
      ]);
      records = labelBreakdown(daily, labeled);
    }
  }

  const [entityNames, providerNameMap] = await Promise.all([
    usageNames(records),
    resolveProviderNames(records, companyView),
  ]);
  const names = { ...entityNames, ...providerNameMap };
  const dayList = usageDays(since, days);
  const aggregated = aggregateCostExplorer(records, {
    groupBy,
    breakdownBy,
    metric,
    days: dayList,
    names,
  });

  const distinct = (pick: (record: ExplorerRecord) => string) =>
    [...new Set(records.map(pick).filter(Boolean))].sort();
  const labelKeys = [...new Set([...recordedLabelKeys, ...allowedKeys])].sort();

  return {
    companyView,
    days,
    groupBy,
    breakdownBy,
    metric,
    source,
    truncated,
    rowCap: EXPLORER_LOG_ROW_CAP,
    filters: {
      model,
      teamId,
      orgId,
      projectId,
      memberId,
      keyId,
      userId,
      labelKey: filterLabelKey,
      labelValue: filterLabelValue,
    },
    totals: aggregated.totals,
    rows: aggregated.rows,
    seriesMode: aggregated.seriesMode,
    seriesKeys: aggregated.seriesKeys,
    series: aggregated.series,
    availableDimensions,
    labelKeys,
    filterOptions: {
      models: distinct((record) => record.model),
      orgs: companyView ? [] : distinct((record) => record.orgId),
      teams: distinct((record) => record.teamId),
      projects: distinct((record) => record.projectId),
      members: distinct((record) => record.memberId),
      keys: distinct((record) => record.keyId),
      users: distinct((record) => record.userId),
      labelValues,
      names,
    },
  };
}
