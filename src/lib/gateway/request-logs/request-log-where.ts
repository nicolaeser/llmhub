import "server-only";
import { not, type ModelAccessor, type ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import { containsPattern, prefixPattern } from "@/lib/db/like";
import { arrays } from "@/lib/db/sql";
import type { Condition, ModelName } from "@/lib/db/types";
import { CONNECT_PREFIX } from "@/lib/gateway/api-paths";
import { createdAtRange, type DateRange } from "@/lib/gateway/request-logs/request-log-query";
import { parseLabelFilter, storedLabel } from "@/lib/usage/labels";
import type { LogFilterValues } from "@/types/logs";
import type { SpendScope } from "@/types/structure";

export type RowFilter<M extends ModelName> = (
  row: ModelAccessor<Contract, M, "public">,
  tools: ModelCallbackTools<Contract, M, "public">,
) => Condition;

type RangeField<C> = { gte(value: Date): C; lt(value: Date): C; lte(value: Date): C };
type EqualityField<C> = { eq(value: string): C };

export function allOf<M extends ModelName>(...filters: RowFilter<M>[]): RowFilter<M> {
  return (row, tools) => tools.fns.and(...filters.map((filter) => filter(row, tools)));
}

export const PROVIDER_AUDIT_OBJECTS = ["provider", "account_routing", "provider_sub_add", "connect_share", "connect_link"];

export function rangeConditions<C>(field: RangeField<C>, range: DateRange | undefined): C[] {
  if (!range) return [];
  return [...(range.gte ? [field.gte(range.gte)] : []), ...(range.lt ? [field.lt(range.lt)] : []), ...(range.lte ? [field.lte(range.lte)] : [])];
}

function scopedConditions<C>(
  row: { userId: EqualityField<C>; keyId: EqualityField<C>; model: EqualityField<C>; orgId: EqualityField<C> },
  filters: LogFilterValues,
  scope: SpendScope,
): C[] {
  return [
    ...(filters.userId ? [row.userId.eq(filters.userId)] : []),
    ...(filters.keyId ? [row.keyId.eq(filters.keyId)] : []),
    ...(filters.model ? [row.model.eq(filters.model)] : []),
    ...(scope.orgId !== undefined ? [row.orgId.eq(scope.orgId)] : []),
    ...(scope.userId !== undefined ? [row.userId.eq(scope.userId)] : []),
  ];
}

export const outsideConnect: RowFilter<"RequestLog"> = (log) => not(log.endpoint.like(prefixPattern(`${CONNECT_PREFIX}/`)));

export function requestLogWhere(filters: LogFilterValues, scope: SpendScope): RowFilter<"RequestLog"> {
  const status = filters.status ? Number(filters.status) : Number.NaN;
  const createdAt = createdAtRange(filters.from, filters.to);
  const label = parseLabelFilter(filters.label);
  return (log, { fns }) =>
    fns.and(
      ...scopedConditions(log, filters, scope),
      ...(filters.requestedModel ? [log.requestedModel.eq(filters.requestedModel)] : []),
      ...(Number.isInteger(status) ? [log.status.eq(status)] : []),
      ...(label ? [arrays.has(fns, log.labels, storedLabel(label))] : []),
      ...(filters.session ? [log.sessionId.eq(filters.session)] : []),
      ...(filters.endpoint ? [log.endpoint.like(containsPattern(filters.endpoint))] : []),
      ...(filters.pii ? [fns.or(arrays.isNotEmpty(fns, log.piiInput), arrays.isNotEmpty(fns, log.piiOutput))] : []),
      ...(filters.guardrail === "any"
        ? [fns.or(log.outcome.eq("guardrail_blocked"), arrays.isNotEmpty(fns, log.guardInput), arrays.isNotEmpty(fns, log.guardOutput))]
        : filters.guardrail === "blocked"
          ? [log.outcome.eq("guardrail_blocked")]
          : filters.guardrail === "flagged"
            ? [
                fns.and(
                  log.outcome.neq("guardrail_blocked"),
                  fns.or(arrays.isNotEmpty(fns, log.guardInput), arrays.isNotEmpty(fns, log.guardOutput)),
                ),
              ]
            : []),
      ...(filters.guardrailHit
        ? [fns.or(arrays.has(fns, log.guardInput, filters.guardrailHit), arrays.has(fns, log.guardOutput, filters.guardrailHit))]
        : []),
      ...rangeConditions(log.createdAt, createdAt),
    );
}

export function spendEventWhere(filters: LogFilterValues, scope: SpendScope): RowFilter<"SpendEvent"> {
  const createdAt = createdAtRange(filters.from, filters.to);
  return (event, { fns }) => fns.and(...scopedConditions(event, filters, scope), ...rangeConditions(event.createdAt, createdAt));
}

export function auditLogWhere(filters: LogFilterValues, seesProviders: boolean): RowFilter<"GatewayAuditLog"> {
  const createdAt = createdAtRange(filters.from, filters.to);
  return (audit, { fns }) =>
    fns.and(...rangeConditions(audit.createdAt, createdAt), ...(seesProviders ? [] : [audit.objectType.notIn(PROVIDER_AUDIT_OBJECTS)]));
}
