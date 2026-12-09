import "server-only";
import db from "@/lib/db/prisma";
import { arrays } from "@/lib/db/sql";
import { AuthError } from "@/lib/auth/errors";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { spendScope } from "@/lib/auth/scope";
import { asStringArray } from "@/lib/gateway/core";
import { outsideConnect } from "@/lib/gateway/request-logs/request-log-where";
import { parseHit } from "@/lib/gateway/safety/guardrails";
import { GUARDRAIL_STATS_WINDOWS } from "@/schemas/guardrails";
import type {
  GuardrailModelStat,
  GuardrailPiiStat,
  GuardrailRuleStat,
  GuardrailStats,
  GuardrailStatsWindow,
} from "@/types/guardrails";

export const GUARDRAIL_STATS_LIMIT = 25_000;
const DAY_MS = 86_400_000;
const MODEL_LIMIT = 10;

export type GuardrailLogSample = {
  model: string;
  outcome: string;
  piiMode: string;
  piiInput: unknown;
  piiOutput: unknown;
  guardInput: unknown;
  guardOutput: unknown;
};

export function statsWindow(days: unknown): GuardrailStatsWindow {
  return GUARDRAIL_STATS_WINDOWS.find((value) => value === days) ?? 7;
}

function hitKind(kind: string): GuardrailRuleStat["kind"] {
  if (kind === "injection") return "injection";
  if (kind === "secret") return "secret";
  return "rule";
}

export function aggregateGuardrailStats(
  rows: readonly GuardrailLogSample[],
  days: GuardrailStatsWindow,
  truncated: boolean,
): GuardrailStats {
  const totals = {
    evaluatedWithHits: 0,
    blocked: 0,
    guardrailBlocked: 0,
    piiBlocked: 0,
    flaggedOnly: 0,
  };
  const rules = new Map<string, GuardrailRuleStat>();
  const pii = new Map<string, GuardrailPiiStat>();
  const models = new Map<string, GuardrailModelStat>();

  for (const row of rows) {
    const guardIn = new Set(asStringArray(row.guardInput));
    const guardOut = new Set(asStringArray(row.guardOutput));
    const piiIn = new Set(asStringArray(row.piiInput));
    const piiOut = new Set(asStringArray(row.piiOutput));
    const guardrailBlocked = row.outcome === "guardrail_blocked";
    const piiBlocked = row.outcome === "pii_blocked";
    const blocked = guardrailBlocked || piiBlocked;
    if (!blocked && !guardIn.size && !guardOut.size && !piiIn.size && !piiOut.size) continue;

    totals.evaluatedWithHits += 1;
    if (blocked) totals.blocked += 1;
    else totals.flaggedOnly += 1;
    if (guardrailBlocked) totals.guardrailBlocked += 1;
    if (piiBlocked) totals.piiBlocked += 1;

    const allGuard = new Set([...guardIn, ...guardOut]);
    for (const hit of allGuard) {
      const parsed = parseHit(hit);
      const current = rules.get(hit) ?? {
        hit,
        kind: hitKind(parsed.kind),
        name: parsed.value,
        total: 0,
        blocked: 0,
        flagged: 0,
        inputHits: 0,
        outputHits: 0,
      };
      current.total += 1;
      if (guardrailBlocked) current.blocked += 1;
      else current.flagged += 1;
      if (guardIn.has(hit)) current.inputHits += 1;
      if (guardOut.has(hit)) current.outputHits += 1;
      rules.set(hit, current);
    }

    const allPii = new Set([...piiIn, ...piiOut]);
    for (const entity of allPii) {
      const current = pii.get(entity) ?? {
        entity,
        total: 0,
        blocked: 0,
        flaggedOrMasked: 0,
        inputHits: 0,
        outputHits: 0,
      };
      current.total += 1;
      if (piiBlocked) current.blocked += 1;
      else current.flaggedOrMasked += 1;
      if (piiIn.has(entity)) current.inputHits += 1;
      if (piiOut.has(entity)) current.outputHits += 1;
      pii.set(entity, current);
    }

    if (row.model) {
      const current = models.get(row.model) ?? { model: row.model, total: 0, blocked: 0, flagged: 0 };
      current.total += 1;
      if (blocked) current.blocked += 1;
      else current.flagged += 1;
      models.set(row.model, current);
    }
  }

  return {
    days,
    truncated,
    totals,
    byRule: [...rules.values()].sort((a, b) => b.total - a.total || b.blocked - a.blocked || a.hit.localeCompare(b.hit)),
    byPii: [...pii.values()].sort((a, b) => b.total - a.total || b.blocked - a.blocked || a.entity.localeCompare(b.entity)),
    byModel: [...models.values()]
      .sort((a, b) => b.total - a.total || b.blocked - a.blocked || a.model.localeCompare(b.model))
      .slice(0, MODEL_LIMIT),
  };
}

export async function loadGuardrailStats(days?: number): Promise<GuardrailStats> {
  const session = await requirePermission(PERMISSIONS.SETTINGS_READ);
  if (!hasPerm(session.permissions, PERMISSIONS.SPEND_READ)) throw new AuthError("FORBIDDEN");
  const windowDays = statsWindow(days);
  const since = new Date(Date.now() - windowDays * DAY_MS);
  const scope = spendScope(session);
  const rows = await db.orm.public.RequestLog.select(
    "model",
    "outcome",
    "piiMode",
    "piiInput",
    "piiOutput",
    "guardInput",
    "guardOutput",
  )
    .where(outsideConnect)
    .where((log, { fns }) =>
      fns.and(
        ...(scope.orgId !== undefined ? [log.orgId.eq(scope.orgId)] : []),
        ...(scope.userId !== undefined ? [log.userId.eq(scope.userId)] : []),
        log.createdAt.gte(since),
        fns.or(
          log.outcome.eq("guardrail_blocked"),
          log.outcome.eq("pii_blocked"),
          arrays.isNotEmpty(fns, log.guardInput),
          arrays.isNotEmpty(fns, log.guardOutput),
          arrays.isNotEmpty(fns, log.piiInput),
          arrays.isNotEmpty(fns, log.piiOutput),
        ),
      ),
    )
    .orderBy((log) => log.createdAt.desc())
    .limit(GUARDRAIL_STATS_LIMIT + 1)
    .all();
  const truncated = rows.length > GUARDRAIL_STATS_LIMIT;
  return aggregateGuardrailStats(truncated ? rows.slice(0, GUARDRAIL_STATS_LIMIT) : rows, windowDays, truncated);
}
