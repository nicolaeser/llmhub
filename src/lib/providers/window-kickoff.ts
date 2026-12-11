import "server-only";

import db from "@/lib/db/prisma";
import { systemPrincipal } from "@/lib/gateway/access/system-principal";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { meter } from "@/lib/gateway/billing/meter";
import { asRecord } from "@/lib/gateway/core";
import { chatOnce } from "@/lib/gateway/dispatch/chat";
import { GateError } from "@/lib/gateway/errors";
import { windowKickoffDue } from "@/lib/gateway/routing/quota";
import { loadGroup } from "@/lib/gateway/routing/runtime";
import { sessionMayBeIdle } from "@/lib/gateway/upstreams/claude-usage";
import { nudgeLimits, snapshotLimitsOf } from "@/lib/gateway/upstreams/limit-store";
import { hidesIdleSession, startsWindows } from "@/lib/gateway/upstreams/provider-kinds";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { ResolvedDeployment, ResolvedModelGroup } from "@/types/routing";

const KICKOFF_PROMPT = "Only reply with ok.";
const KICKOFF_SWEEP_LIMIT = 8;

type KickoffTarget = {
  providerId: string;
  kind: string;
  model: string;
  dep: ResolvedDeployment;
  group: ResolvedModelGroup;
  lastKickoff: Date | null;
  version: number;
};

async function kickoffGroups(models: string[]): Promise<Map<string, ResolvedModelGroup>> {
  const groups = new Map<string, ResolvedModelGroup>();
  for (const model of new Set(models)) {
    try {
      groups.set(model, await loadGroup(model));
    } catch (err) {
      logger.warn("provider.window_kickoff_model_missing", { model, ...errorFields(err) });
    }
  }
  return groups;
}

async function dueKickoffs(now = Date.now()): Promise<KickoffTarget[]> {
  const policies = await db.orm.public.AccountRouting.where((row) => row.kickoffModel.neq(""))
    .select("kind", "kickoffModel")
    .all();
  const models = new Map(policies.filter((row) => startsWindows(row.kind)).map((row) => [row.kind, row.kickoffModel]));
  if (!models.size) return [];
  const accounts = await db.orm.public.ProviderConnection.where({ enabled: true })
    .where((provider, { fns }) => fns.and(provider.kind.in([...models.keys()]), provider.login.some({ status: "active" })))
    .select("id", "kind")
    .include("limitSnapshot", (snapshot) => snapshot.select("limits", "fetchedAt", "kickoffAt", "version"))
    .all();
  const groups = await kickoffGroups([...models.values()]);
  const due: KickoffTarget[] = [];
  for (const account of accounts) {
    const model = models.get(account.kind)!;
    const group = groups.get(model);
    const dep = group?.mapped.find((item) => item.provider?.id === account.id);
    const snapshot = account.limitSnapshot;
    if (!group || !dep || !snapshot?.fetchedAt) continue;
    const { kickoffAt: lastKickoff, version } = snapshot;
    const { limits, kickoffResets } = snapshotLimitsOf(snapshot.limits);
    const probeSession = hidesIdleSession(account.kind) && limits !== null && sessionMayBeIdle(limits);
    if (!windowKickoffDue(limits, dep.model, lastKickoff?.getTime() ?? null, now, { kickoffResets, probeSession })) continue;
    due.push({ providerId: account.id, kind: account.kind, model, dep, group, lastKickoff, version });
    if (due.length >= KICKOFF_SWEEP_LIMIT) break;
  }
  return due;
}

async function claimKickoff(target: KickoffTarget, now: number): Promise<boolean> {
  const last = target.lastKickoff;
  const claimed = await db.orm.public.ProviderLimitSnapshot.where({ providerId: target.providerId, version: target.version })
    .where((snapshot) => (last === null ? snapshot.kickoffAt.isNull() : snapshot.kickoffAt.eq(last)))
    .updateAndCount({ kickoffAt: new Date(now) });
  return claimed > 0;
}

async function sendKickoff(target: KickoffTarget): Promise<boolean> {
  const body = { model: target.model, messages: [{ role: "user", content: KICKOFF_PROMPT }] };
  const usage = meter(systemPrincipal("kickoff"), target.model, body);
  try {
    const json = await chatOnce(target.dep, target.group, body, target.model);
    await usage.ok({ dep: target.dep, group: target.group, json, status: 200 }, usageFromUnknown(asRecord(json)?.usage, json));
    logger.info("provider.window_kickoff", { providerId: target.providerId, kind: target.kind, model: target.model });
    return true;
  } catch (err) {
    await usage.fail(err);
    logger.warn("provider.window_kickoff_failed", {
      providerId: target.providerId,
      kind: target.kind,
      model: target.model,
      status: err instanceof GateError ? err.status : null,
      ...errorFields(err),
    });
    return false;
  } finally {
    nudgeLimits(target.providerId, target.kind);
  }
}

export async function runWindowKickoffs(now = Date.now()): Promise<number> {
  const due = await dueKickoffs(now);
  const sent = await Promise.all(
    due.map(async (target) => ((await claimKickoff(target, now)) ? sendKickoff(target) : false)),
  );
  return sent.filter(Boolean).length;
}
