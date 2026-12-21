import "server-only";

import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import db from "@/lib/db/prisma";
import { systemEndpoint } from "@/lib/gateway/access/system-callers";
import { systemPrincipal } from "@/lib/gateway/access/system-principal";
import { usageFromUnknown } from "@/lib/gateway/billing/billing";
import { meter } from "@/lib/gateway/billing/meter";
import { asRecord } from "@/lib/gateway/core";
import { chatOnce } from "@/lib/gateway/dispatch/chat";
import { GateError } from "@/lib/gateway/errors";
import { cooldownEnds } from "@/lib/gateway/routing/provider-health";
import { ceilingReset, KICKOFF_RESET_GRACE_MS, windowKickoffSchedule, type KickoffSchedule } from "@/lib/gateway/routing/quota";
import { loadGroup } from "@/lib/gateway/routing/runtime";
import { sessionMayBeIdle } from "@/lib/gateway/upstreams/claude-usage";
import { nudgeLimits, snapshotLimitsOf } from "@/lib/gateway/upstreams/limit-store";
import { hidesIdleSession, startsWindows } from "@/lib/gateway/upstreams/provider-kinds";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { USAGE_CEILING_MAX } from "@/schemas/providers";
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

type KickoffAccount = {
  id: string;
  kind: string;
  limitSnapshot: { limits: unknown; fetchedAt: Date | null; kickoffAt: Date | null; version: number } | null;
};

type KickoffPlan = {
  reason: KickoffSchedule["reason"] | "off" | "paused" | "shared" | "login" | "unmapped" | "cooling" | "ceiling";
  nextAt: number | null;
  target: KickoffTarget | null;
};

function skipped(reason: KickoffPlan["reason"]): KickoffPlan {
  return { reason, nextAt: null, target: null };
}

function earlierPlan(best: KickoffPlan | null, plan: KickoffPlan) {
  if (!best) return plan;
  if (Boolean(best.target) !== Boolean(plan.target)) return plan.target ? plan : best;
  return (plan.nextAt ?? Infinity) < (best.nextAt ?? Infinity) ? plan : best;
}

function accountKickoff(
  account: KickoffAccount,
  model: string,
  group: ResolvedModelGroup | undefined,
  cooling: Map<string, number>,
  now: number,
): KickoffPlan {
  const snapshot = account.limitSnapshot;
  if (!group) return skipped("unmapped");
  if (!snapshot?.fetchedAt) return skipped("missing");
  const { limits, kickoffResets } = snapshotLimitsOf(snapshot.limits);
  if (!limits) return skipped("missing");
  const { kickoffAt: lastKickoff, version } = snapshot;
  const probeSession = hidesIdleSession(account.kind) && sessionMayBeIdle(limits);
  let best: KickoffPlan | null = null;
  for (const dep of group.mapped) {
    if (dep.provider?.id !== account.id || dep.provider.connect) continue;
    const schedule = windowKickoffSchedule(limits, dep.model, lastKickoff?.getTime() ?? null, now, {
      kickoffResets,
      probeSession,
    });
    const until = cooling.get(dep.id);
    const ceiling = ceilingReset(limits, dep.model, dep.provider.usageCeiling ?? USAGE_CEILING_MAX, now);
    if (schedule.reason === "limited" || ceiling !== undefined || until !== undefined) {
      const reason = schedule.reason === "limited" ? "limited" : ceiling !== undefined ? "ceiling" : "cooling";
      const nextAt = schedule.nextAt === null || ceiling === null ? null : Math.max(schedule.nextAt, ceiling ?? 0, until ?? 0);
      best = earlierPlan(best, { reason, nextAt, target: null });
    } else {
      const target = { providerId: account.id, kind: account.kind, model, dep, group, lastKickoff, version };
      if (schedule.reason === "due") return { ...schedule, target };
      best = earlierPlan(best, { ...schedule, target });
    }
  }
  return best ?? skipped("unmapped");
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
  const cooling = await cooldownEnds(
    [...groups.values()].flatMap((group) => group.mapped.map((dep) => dep.id)),
    now,
  );
  const due: KickoffTarget[] = [];
  for (const account of accounts) {
    const model = models.get(account.kind)!;
    const plan = accountKickoff(account, model, groups.get(model), cooling, now);
    if (plan.reason === "due" && plan.target) due.push(plan.target);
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
  const sent = await Promise.all(due.map(async (target) => ((await claimKickoff(target, now)) ? sendKickoff(target) : false)));
  return sent.filter(Boolean).length;
}

async function inspectKickoff(id: string) {
  if (typeof id !== "string" || !id) throw new Error("MISSING_ID");
  const account = await db.orm.public.ProviderConnection.where({ id })
    .select("id", "kind", "enabled")
    .include("connect", (connect) => connect.select("providerId"))
    .include("login", (login) => login.select("status"))
    .include("limitSnapshot", (snapshot) => snapshot.select("limits", "fetchedAt", "kickoffAt", "version"))
    .first();
  if (!account) throw new Error("NOT_FOUND");
  if (!startsWindows(account.kind)) throw new Error("UNKNOWN_PROVIDER_KIND");
  const [policy, success] = await Promise.all([
    db.orm.public.AccountRouting.where({ kind: account.kind }).select("kickoffModel").first(),
    db.orm.public.RequestLog.where({ providerId: id, endpoint: systemEndpoint("kickoff"), outcome: "ok" })
      .select("createdAt")
      .orderBy((log) => log.createdAt.desc())
      .first(),
  ]);
  const model = policy?.kickoffModel ?? "";
  const lastAttempt = account.limitSnapshot?.kickoffAt?.getTime() ?? null;
  const now = Date.now();

  const planForAccount = async (): Promise<KickoffPlan> => {
    if (account.connect) return skipped("shared");
    if (!model) return skipped("off");
    if (!account.enabled) return skipped("paused");
    if (account.login?.status !== "active") return skipped("login");
    const group = (await kickoffGroups([model])).get(model);
    const ids = group?.mapped.filter((dep) => dep.provider_id === id).map((dep) => dep.id) ?? [];
    return accountKickoff(account, model, group, await cooldownEnds(ids, now), now);
  };

  const { reason, nextAt, target } = await planForAccount();
  const canTest = target !== null && reason !== "grace" && (lastAttempt === null || now - lastAttempt >= KICKOFF_RESET_GRACE_MS);
  return {
    target,
    view: { model, lastAttempt, lastSuccess: success?.createdAt.getTime() ?? null, reason, nextAt, canTest },
  };
}

export async function loadKickoffDiagnostics(id: string) {
  await requirePlatformPermission(PERMISSIONS.PROVIDERS_READ);
  return (await inspectKickoff(id)).view;
}

export async function testWindowKickoff(input: { id: string; model: string; lastAttempt: number | null }) {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!input || typeof input.model !== "string") throw new Error("VALIDATION");
  const { target, view } = await inspectKickoff(input.id);
  if (!target || !view.canTest || view.model !== input.model || view.lastAttempt !== input.lastAttempt) {
    return { result: "skipped" as const, view };
  }
  if (!(await claimKickoff(target, Date.now()))) {
    return { result: "skipped" as const, view: (await inspectKickoff(input.id)).view };
  }
  const sent = await sendKickoff(target);
  await writeAudit({
    actor: session.user.id,
    action: "provider.kickoff_test",
    objectType: "provider",
    objectId: input.id,
    after: { model: target.model, sent },
  });
  return { result: sent ? ("sent" as const) : ("failed" as const), view: (await inspectKickoff(input.id)).view };
}
