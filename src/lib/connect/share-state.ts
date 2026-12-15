import "server-only";
import db from "@/lib/db/prisma";
import {
  asksNoLogging,
  asksNoPii,
  CONNECT_HUB_HEADER,
  CONNECT_MAX_CEILING,
  CONNECT_PROTOCOL,
  CONNECT_VERSION_HEADER,
  maskedAccount,
} from "@/lib/connect/protocol";
import { modelPermitted } from "@/lib/gateway/access/gate";
import { periodSpend } from "@/lib/gateway/billing/period";
import { VERSION } from "@/lib/gateway/core";
import { contentSkip } from "@/lib/gateway/request-logs/request-log";
import { requestEnterprise, resolvePii } from "@/lib/settings/enterprise";
import { hubName } from "@/lib/gateway/upstreams/connect";
import { limitsOf } from "@/lib/gateway/upstreams/limit-store";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { discoveredOf } from "@/lib/gateway/upstreams/provider-prices";
import { modelRole } from "@/lib/models/model-role";
import { money } from "@/lib/utils/money";
import type {
  ConnectAccountStatus,
  ConnectBudgetUsage,
  ConnectShareAuth,
  ConnectState,
  ConnectStateAccount,
} from "@/types/connect";
import type { SpendHolder } from "@/types/billing";
import type { Principal } from "@/types/gateway";
import type { LimitWindow, SubscriptionLimits } from "@/types/providers";

const PEER_SEEN_GAP_MS = 60_000;
const CONNECT_ACCOUNT_NAME_MAX = 320;
const PEER_NAME_MAX = 253;
const PEER_VERSION_MAX = 40;
const PRINTABLE = /^[\x20-\x7e]*$/;

export function sharedWindow(window: LimitWindow, ceiling: number): LimitWindow {
  if (ceiling >= CONNECT_MAX_CEILING) return window;
  const usedPercent = Math.min(100, Math.round((window.usedPercent * 1000) / ceiling) / 10);
  const shared: LimitWindow = {
    scope: window.scope,
    usedPercent,
    windowSeconds: window.windowSeconds,
    resetsAt: window.resetsAt,
    limitReached: window.limitReached || window.usedPercent >= ceiling,
  };
  if (window.key !== undefined) shared.key = window.key;
  if (window.exactScope !== undefined) shared.exactScope = window.exactScope;
  if (window.accountBucket !== undefined) shared.accountBucket = window.accountBucket;
  if (window.label !== undefined) shared.label = window.label;
  return shared;
}

export function sharedLimits(limits: SubscriptionLimits, ceiling: number): SubscriptionLimits {
  return {
    plan: limits.plan,
    windows: limits.windows.map((window) => sharedWindow(window, ceiling)),
    credits: null,
    resetCredits: null,
    extraUsage: null,
    fetchedAt: limits.fetchedAt,
    ...(limits.observedAt ? { observedAt: limits.observedAt } : {}),
  };
}

export function shareBudgetUsage(
  key: Pick<SpendHolder, "maxBudget" | "budgetDuration" | "spend" | "spendResetAt" | "createdAt"> | null,
  boost: number,
  now: Date,
): ConnectBudgetUsage | null {
  const maxBudget = money(key?.maxBudget ?? 0);
  if (!key || !(maxBudget > 0)) return null;
  const period = periodSpend(key, now);
  return { spend: period.spend, maxBudget, boost, resetsAt: period.resetsAt };
}

export function sharedStatus(
  share: Pick<ConnectShareAuth, "enabled">,
  provider: { kind: string; enabled: boolean; login: { status: string } | null },
): ConnectAccountStatus {
  if (isSignInKind(provider.kind) && provider.login?.status !== "active") return "expired";
  return share.enabled && provider.enabled ? "active" : "paused";
}

export async function storesContent(principal: Principal): Promise<boolean> {
  return (await contentSkip(principal, await requestEnterprise(principal))) === "";
}

export async function inspectsPii(principal: Principal): Promise<boolean> {
  return (await resolvePii(principal)).enabled;
}

export async function connectState(share: ConnectShareAuth, principal: Principal): Promise<ConnectState> {
  const [logged, pii] = await Promise.all([storesContent(principal), inspectsPii(principal)]);
  const [providers, routes] = share.accountIds.length
    ? await Promise.all([
        db.orm.public.ProviderConnection.where((provider) => provider.id.in(share.accountIds))
          .select("id", "name", "kind", "enabled", "internal", "discovered", "usageCeiling")
          .include("login", (login) => login.select("account", "plan", "status"))
          .include("limitSnapshot", (snapshot) => snapshot.select("limits", "fetchedAt"))
          .orderBy((provider) => provider.createdAt.asc())
          .all(),
        db.orm.public.Deployment.where((route, { fns }) =>
          fns.and(route.providerId.in(share.accountIds), route.group.some({ enabled: true })),
        )
          .select("providerId", "model", "groupAlias")
          .all(),
      ])
    : [[], []];
  const served = new Map<string, Set<string>>();
  for (const route of routes) {
    if (!route.providerId || !route.model || !modelPermitted(principal, route.groupAlias)) continue;
    served.set(route.providerId, (served.get(route.providerId) ?? new Set()).add(route.model));
  }
  const accounts = providers.flatMap((provider): ConnectStateAccount[] => {
    const models = served.get(provider.id) ?? new Set<string>();
    if (!isSignInKind(provider.kind)) {
      if (provider.internal || !share.apiAccountIds.includes(provider.id)) return [];
      return [
        {
          id: provider.id,
          kind: provider.kind,
          account: provider.name.slice(0, CONNECT_ACCOUNT_NAME_MAX),
          plan: "",
          status: sharedStatus(share, provider),
          limits: null,
          models: discoveredOf(provider.discovered).filter(
            (model) => models.has(model.id) && (model.systemOne || modelRole([model.id, model.name]) === "chat"),
          ),
        },
      ];
    }
    if (!provider.login) return [];
    const stored = provider.limitSnapshot?.fetchedAt ? limitsOf(provider.limitSnapshot.limits) : null;
    return [
      {
        id: provider.id,
        kind: provider.kind,
        account: maskedAccount(provider.login.account),
        plan: stored?.plan || provider.login.plan,
        status: sharedStatus(share, provider),
        limits: stored ? sharedLimits(stored, Math.min(share.usageCeiling, provider.usageCeiling)) : null,
        models: discoveredOf(provider.discovered).filter((model) => models.has(model.id)),
      },
    ];
  });
  return {
    protocol: CONNECT_PROTOCOL,
    hub: { name: hubName(), version: VERSION },
    share: { id: share.id, enabled: share.enabled, usageCeiling: share.usageCeiling },
    logging: { content: logged, pii },
    accounts,
    at: new Date().toISOString(),
  };
}

function peerValue(headers: Headers, name: string, max: number): string {
  const value = headers.get(name)?.trim() ?? "";
  return PRINTABLE.test(value) ? value.slice(0, max) : "";
}

export function connectPeer(headers: Headers): { name: string; version: string } {
  return {
    name: peerValue(headers, CONNECT_HUB_HEADER, PEER_NAME_MAX),
    version: peerValue(headers, CONNECT_VERSION_HEADER, PEER_VERSION_MAX),
  };
}

export async function noteConnectPeer(shareId: string, headers: Headers, now = Date.now()): Promise<void> {
  const { name: peerName, version: peerVersion } = connectPeer(headers);
  const peerNoLogging = asksNoLogging(headers);
  const peerNoPii = asksNoPii(headers);
  await db.orm.public.ConnectShare.where({ id: shareId })
    .where((share, { fns }) =>
      fns.or(
        share.lastSeenAt.isNull(),
        share.lastSeenAt.lt(new Date(now - PEER_SEEN_GAP_MS)),
        share.peerName.neq(peerName),
        share.peerVersion.neq(peerVersion),
        share.peerNoLogging.neq(peerNoLogging),
        share.peerNoPii.neq(peerNoPii),
      ),
    )
    .updateAndCount({ lastSeenAt: new Date(now), peerName, peerVersion, peerNoLogging, peerNoPii });
}
