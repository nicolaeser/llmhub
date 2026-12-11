import "server-only";
import db from "@/lib/db/prisma";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, spendScope } from "@/lib/auth/scope";
import { failingProviders, capRatio, nearCap, orderSteps, rankAttention } from "@/lib/console/overview-view";
import { periodWindow } from "@/lib/embed/periods";
import { mayEmbed } from "@/lib/embed/widgets";
import { loadModelPolicies } from "@/lib/gateway/access/model-access";
import { loadProviderHealth } from "@/lib/gateway/routing/health-report";
import { keyState } from "@/lib/keys/pause";
import { keyHolds, listKeys } from "@/lib/keys/view";
import { budgetRatio, companyHref } from "@/lib/tenancy/company-view";
import { loadCompany, loadCompanyDirectory } from "@/lib/tenancy/structure";
import { dailyUsageTotals } from "@/lib/usage/usage-totals";
import type { Permission } from "@/types/auth";
import type { OverviewAttention, OverviewDay, OverviewPage, OverviewStep, ScopeKind } from "@/types/console";
import type { SpendScope } from "@/types/structure";

export type PageAccess = (permissions: readonly Permission[], pathname: string, scope: ScopeKind) => boolean;

const HEALTH_MINUTES = 15;

async function overviewUsage(scope: SpendScope, now: Date) {
  const { days, from, to } = periodWindow("7d", now);
  const rows = await dailyUsageTotals(scope, from, to);
  const byDay = new Map(rows.map((row) => [row.day, row]));
  const daily: OverviewDay[] = days.map((day) => {
    const row = byDay.get(day);
    return {
      day,
      spend: row?.cost ?? 0,
      requests: row?.requests ?? 0,
      errors: row?.errors ?? 0,
      tokens: row?.tokens ?? 0,
    };
  });
  const week = { spend: 0, requests: 0, errors: 0, tokens: 0 };
  for (const row of daily) {
    week.spend += row.spend;
    week.requests += row.requests;
    week.errors += row.errors;
    week.tokens += row.tokens;
  }
  week.spend = Number(week.spend.toFixed(10));
  const { spend, requests, errors, tokens } = daily.at(-1)!;
  return { daily, week, today: { spend, requests, errors, tokens } };
}

export async function loadOverview(canOpen: PageAccess): Promise<OverviewPage> {
  const session = await requireActor();
  const company = companyOf(session);
  const scope: ScopeKind = company ? "company" : "platform";
  const can = (permission: Permission) => hasPerm(session.permissions, permission);
  const opens = (pathname: string) => canOpen(session.permissions, pathname, scope);
  const linkTo = (pathname: string, href = pathname) => (opens(pathname) ? href : null);
  if (!opens("/overview")) throw new AuthError("FORBIDDEN");

  const platform = scope === "platform";
  const readsProviders = platform && can(PERMISSIONS.PROVIDERS_READ);
  const readsModels = platform && can(PERMISSIONS.MODELS_READ);
  const readsCompanies = can(PERMISSIONS.TENANCY_READ);
  const readsKeys = can(PERMISSIONS.KEYS_READ);
  const readsSpend = can(PERMISSIONS.SPEND_READ);
  const spend = readsSpend ? spendScope(session) : null;
  const now = Date.now();
  const nowDate = new Date(now);

  const [providerCount, health, models, directory, ownCompany, keys, usage, firstRequest] = await Promise.all([
    readsProviders ? db.orm.public.ProviderConnection.aggregate((aggregate) => ({ providers: aggregate.count() })).then((row) => row.providers) : null,
    readsProviders ? loadProviderHealth(HEALTH_MINUTES) : null,
    readsModels ? loadModelPolicies() : null,
    readsCompanies && platform ? loadCompanyDirectory() : null,
    readsCompanies && company ? loadCompany(company) : null,
    readsKeys ? listKeys(session).then(async (rows) => ({ rows, held: await keyHolds(rows) })) : null,
    spend ? overviewUsage(spend, nowDate) : null,
    spend
      ? db.orm.public.UsageDaily.where(spend)
          .where((usage) => usage.requests.gt(0))
          .select("day")
          .first()
      : null,
  ]);

  const logsHref = linkTo("/logs");
  const steps: OverviewStep[] = [];
  if (providerCount !== null) steps.push({ id: "provider", done: providerCount > 0, href: linkTo("/providers") });
  if (models !== null) steps.push({ id: "model", done: models.length > 0, href: linkTo("/models") });
  if (directory !== null) steps.push({ id: "company", done: directory.rows.length > 0, href: linkTo("/companies") });
  if (keys !== null) steps.push({ id: "key", done: keys.rows.length > 0, href: linkTo("/keys") });
  if (spend !== null) {
    const playground = can(PERMISSIONS.PLAYGROUND_USE) ? linkTo("/developer", "/developer?tab=playground") : null;
    steps.push({
      id: "request",
      done: firstRequest !== null,
      href: playground ?? logsHref,
    });
  }

  const failing = health ? failingProviders(health.deployments, now) : [];
  const attention: OverviewAttention[] = [];
  for (const row of directory?.rows ?? []) {
    const ratio = budgetRatio(row.budget);
    if (nearCap(ratio)) {
      attention.push({
        kind: "budget",
        id: `company:${row.id}`,
        target: "company",
        name: row.alias,
        ratio,
        href: linkTo("/companies", companyHref({ orgId: row.id, tab: null, node: null }, true)),
      });
    }
  }
  const own = ownCompany?.orgs[0];
  const ownRatio = own ? budgetRatio(own.budget) : null;
  if (own && nearCap(ownRatio)) {
    attention.push({ kind: "budget", id: `company:${own.id}`, target: "company", name: own.alias, ratio: ownRatio, href: linkTo("/companies") });
  }
  for (const key of keys?.rows ?? []) {
    const ratio = capRatio(key.spend, key.max_budget);
    if (nearCap(ratio)) {
      attention.push({
        kind: "budget",
        id: `key:${key.token_id}`,
        target: "key",
        name: key.key_alias || key.key_name,
        ratio,
        href: linkTo("/keys", `/keys/${encodeURIComponent(key.token_id)}`),
      });
    }
  }
  for (const provider of failing) {
    attention.push({
      kind: "provider",
      id: `provider:${provider.name}`,
      name: provider.name,
      failures: provider.failures,
      cooling: provider.cooling,
      href: linkTo("/providers", "/providers?tab=health"),
    });
  }
  if (usage && usage.today.errors > 0) {
    attention.push({ kind: "errors", id: "errors:today", count: usage.today.errors, href: logsHref });
  }

  return {
    at: now,
    canEmbed: mayEmbed(session),
    steps: orderSteps(steps),
    today: usage?.today ?? null,
    week: usage?.week ?? null,
    daily: usage?.daily ?? null,
    usageHref: linkTo("/usage"),
    logsHref,
    keys: keys
      ? {
          total: keys.rows.length,
          active: keys.rows.filter(
            (key) =>
              keyState(
                { blocked: key.blocked, paused: key.paused, pausedUntil: key.paused_until },
                nowDate,
                keys.held[key.token_id],
              ) === "active",
          ).length,
        }
      : null,
    providers: providerCount !== null ? { total: providerCount, online: Math.max(0, providerCount - failing.length) } : null,
    attention: rankAttention(attention),
    concepts: [
      { id: "company", href: linkTo("/companies") },
      { id: "key", href: linkTo("/keys") },
      { id: "preset", href: platform ? linkTo("/models", "/models?tab=presets") : null },
      { id: "guardrail", href: linkTo("/guardrails") },
    ],
  };
}
