import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import type { JsonValue } from "@/lib/db/types";
import { writeAudit } from "@/lib/audit";
import { readLinkState } from "@/lib/connect/link-client";
import { connectBaseUrl, heldForPolicy, hostLogging } from "@/lib/connect/protocol";
import { scheduleCatalogTask } from "@/lib/gateway/catalog/catalog-tasks";
import { reactivateAccount } from "@/lib/gateway/routing/account-reactivation";
import { forgetConnectAccounts } from "@/lib/gateway/routing/connect-accounts";
import { forgetConnectLink } from "@/lib/gateway/upstreams/connect";
import { storeProviderModels } from "@/lib/gateway/upstreams/discovery";
import { storeSharedLimits } from "@/lib/gateway/upstreams/limit-store";
import { isSignInKind, PROVIDER_CATALOG } from "@/lib/gateway/upstreams/provider-kinds";
import { acquireLease, releaseLease } from "@/lib/jobs/lease";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { removeProviderConnection } from "@/lib/providers/provider-removal";
import { notifyLive } from "@/lib/updates/live-topics";
import type {
  ConnectFetchFailure,
  ConnectLinkStatus,
  ConnectState,
  ConnectStateAccount,
  ConnectSyncOptions,
  ConnectSyncPlan,
  ConnectSyncResult,
} from "@/types/connect";
import type { ProviderSyncRecord } from "@/types/providers";

export const CONNECT_SYNC_MS = 50_000;
export const CONNECT_REVOKED_RETRY_MS = 15 * 60_000;
export const CONNECT_MODELS_GAP_MS = 10 * 60_000;
const SYNC_LEASE_MS = 60_000;
const SWEEP_BATCH = 20;
const LEASE_ATTEMPTS = 40;
const LEASE_RETRY_MS = 500;
const SYNC_CONCURRENCY = 4;
const PROVIDER_NAME_MAX = 120;

type SyncPass = Required<ConnectSyncOptions> & { actor: string; now: number };

type LinkRow = {
  id: string;
  label: string;
  baseUrl: string;
  token: string;
  internal: boolean;
  status: string;
  requireNoLogging: boolean;
  hostLogsContent: boolean | null;
  requireNoPii: boolean;
  hostInspectsPii: boolean | null;
  syncedAt: Date | null;
};

export const LINK_SYNC_FIELDS = [
  "id",
  "label",
  "baseUrl",
  "token",
  "internal",
  "status",
  "requireNoLogging",
  "hostLogsContent",
  "requireNoPii",
  "hostInspectsPii",
  "syncedAt",
] as const;

function leaseKey(linkId: string): string {
  return `connect_link_sync:${linkId}`;
}

export function connectSyncPlan(existing: { providerId: string; remoteId: string }[], accounts: ConnectStateAccount[]): ConnectSyncPlan {
  const known = new Map(existing.map((row) => [row.remoteId, row.providerId]));
  const offered = new Set(accounts.map((account) => account.id));
  const plan: ConnectSyncPlan = { create: [], update: [], remove: [] };
  for (const account of accounts) {
    const providerId = known.get(account.id);
    if (providerId) plan.update.push({ providerId, account });
    else plan.create.push(account);
  }
  for (const row of existing) {
    if (!offered.has(row.remoteId)) plan.remove.push(row.providerId);
  }
  return plan;
}

function accountName(account: ConnectStateAccount): string {
  const kindName = PROVIDER_CATALOG.find((spec) => spec.kind === account.kind)?.name ?? account.kind;
  if (isSignInKind(account.kind) || !account.account) return kindName;
  return account.account.slice(0, PROVIDER_NAME_MAX);
}

async function addAccount(link: LinkRow, account: ConnectStateAccount, pass: SyncPass): Promise<boolean> {
  let providerId: string;
  try {
    providerId = await db.transaction(async (tx) => {
      const row = await tx.orm.public.ProviderConnection.create({
        name: accountName(account),
        kind: account.kind,
        baseUrl: connectBaseUrl(link.baseUrl),
        newModels: "active",
        discovered: account.models as JsonValue,
      });
      await tx.orm.public.ConnectAccount.create({
        providerId: row.id,
        linkId: link.id,
        remoteId: account.id,
        account: account.account,
        plan: account.plan,
        status: account.status,
      });
      return row.id;
    });
  } catch (err) {
    if (isUniqueViolation(err)) return false;
    throw err;
  }
  if (isSignInKind(account.kind)) await storeSharedLimits(providerId, account.limits, pass.now);
  await writeAudit({
    actor: pass.actor,
    action: "connect_link.account_added",
    objectType: "provider",
    objectId: providerId,
    after: { link: link.id, label: link.label, kind: account.kind, account: account.account, models: account.models.length },
  });
  await scheduleCatalogTask({ task: "provider", providerId }, pass.catalogDelayMs);
  return true;
}

async function updateAccount(providerId: string, account: ConnectStateAccount, pass: SyncPass, unheld: boolean): Promise<boolean> {
  const row = await db.orm.public.ProviderConnection.where({ id: providerId })
    .include("connect", (connect) => connect.select("account", "plan", "status"))
    .first();
  if (!row?.connect) return false;
  const { connect, ...provider } = row;
  let changed = false;
  let reactivated = false;
  if (connect.account !== account.account || connect.plan !== account.plan || connect.status !== account.status) {
    const updated = await db.orm.public.ConnectAccount.where({ providerId }).update({
      account: account.account,
      plan: account.plan,
      status: account.status,
    });
    if (!updated) return false;
    if (account.status === "active" && connect.status !== "active") {
      await reactivateAccount(providerId);
      reactivated = true;
    }
    changed = true;
  }
  if (unheld && !reactivated && account.status === "active") await reactivateAccount(providerId);
  const modelsDue = pass.forceModels || pass.now - provider.updatedAt.getTime() >= CONNECT_MODELS_GAP_MS;
  const modelsChanged = modelsDue && (await updateModels(provider, account, pass));
  const stored = isSignInKind(account.kind) && (await storeSharedLimits(providerId, account.limits, pass.now));
  return changed || modelsChanged || stored;
}

async function updateModels(provider: ProviderSyncRecord, account: ConnectStateAccount, pass: SyncPass): Promise<boolean> {
  const { diff } = await storeProviderModels(provider, account.models, pass.actor, { allowEmpty: true });
  if (diff.removed.length) {
    await db.orm.public.Deployment.where({ providerId: provider.id })
      .where((route) => route.model.in(diff.removed))
      .deleteAndCount();
    await db.orm.public.CatalogEntry.where({ providerId: provider.id })
      .where((entry) => entry.upstreamId.in(diff.removed))
      .deleteAndCount();
  }
  if (diff.changed) await scheduleCatalogTask({ task: "provider", providerId: provider.id }, pass.catalogDelayMs);
  return diff.changed;
}

async function removeAccount(link: LinkRow, providerId: string, actor: string, reason: string): Promise<void> {
  const result = await removeProviderConnection(providerId);
  await writeAudit({
    actor,
    action: "connect_link.account_removed",
    objectType: "provider",
    objectId: providerId,
    after: {
      link: link.id,
      label: link.label,
      kind: result.row.kind,
      reason,
      removedRoutes: result.routes,
      removedGroups: result.removedGroups,
      emptyGroups: result.emptyGroups,
    },
  });
}

export async function removeLinkAccounts(link: LinkRow, actor: string, reason: string): Promise<number> {
  const rows = await db.orm.public.ConnectAccount.where({ linkId: link.id }).select("providerId").all();
  for (const row of rows) await removeAccount(link, row.providerId, actor, reason);
  if (rows.length) {
    forgetConnectAccounts();
    await scheduleCatalogTask({ task: "rebuild" });
  }
  return rows.length;
}

export async function applyConnectState(
  link: LinkRow,
  state: ConnectState,
  actor: string,
  options: ConnectSyncOptions = {},
): Promise<ConnectSyncResult> {
  const pass: SyncPass = {
    actor,
    now: Date.now(),
    forceModels: options.forceModels ?? false,
    catalogDelayMs: options.catalogDelayMs ?? 0,
  };
  const existing = await db.orm.public.ConnectAccount.where({ linkId: link.id }).select("providerId", "remoteId").all();
  const plan = connectSyncPlan(existing, state.accounts);
  const hostLogsContent = state.logging?.content ?? null;
  const hostInspectsPii = state.logging?.pii ?? null;
  const loggingChanged = hostLogsContent !== link.hostLogsContent || hostInspectsPii !== link.hostInspectsPii;
  const unheld = heldForPolicy(link) && !heldForPolicy({ ...link, hostLogsContent, hostInspectsPii });
  let added = 0;
  let changed = 0;
  for (const account of plan.create) {
    if (await addAccount(link, account, pass)) added += 1;
  }
  for (const entry of plan.update) {
    if (await updateAccount(entry.providerId, entry.account, pass, unheld)) changed += 1;
  }
  for (const providerId of plan.remove) await removeAccount(link, providerId, actor, "unshared");
  if (plan.remove.length) await scheduleCatalogTask({ task: "rebuild" }, pass.catalogDelayMs);
  if (loggingChanged) await recordLoggingChange(link, hostLogsContent, hostInspectsPii, actor);
  await db.orm.public.ConnectLink.where({ id: link.id }).update({
    status: "active",
    error: "",
    hostName: state.hub.name,
    hostVersion: state.hub.version,
    hostPaused: !state.share.enabled,
    hostLogsContent,
    hostInspectsPii,
    usageCeiling: state.share.usageCeiling,
    syncedAt: new Date(pass.now),
    checkedAt: new Date(pass.now),
  });
  if (link.status !== "active") forgetConnectLink(link.id);
  if (added || changed || plan.remove.length || loggingChanged || link.status !== "active") {
    forgetConnectAccounts();
    notifyLive("limits");
  }
  return { status: "active", failure: null, added, removed: plan.remove.length, changed };
}

async function recordLoggingChange(
  link: LinkRow,
  hostLogsContent: boolean | null,
  hostInspectsPii: boolean | null,
  actor: string,
): Promise<void> {
  if (!link.syncedAt) return;
  const before = {
    logging: hostLogging(link.hostLogsContent),
    pii: hostLogging(link.hostInspectsPii),
    held: heldForPolicy(link),
  };
  const after = {
    logging: hostLogging(hostLogsContent),
    pii: hostLogging(hostInspectsPii),
    held: heldForPolicy({ ...link, hostLogsContent, hostInspectsPii }),
  };
  logger.warn("connect.link_logging_changed", {
    link: link.id,
    before: before.logging,
    after: after.logging,
    beforePii: before.pii,
    afterPii: after.pii,
    held: after.held,
  });
  await writeAudit({
    actor,
    action: "connect_link.logging_changed",
    objectType: "connect_link",
    objectId: link.id,
    before,
    after: { ...after, label: link.label },
  });
}

async function recordFailure(link: LinkRow, failure: ConnectFetchFailure, now: number): Promise<ConnectSyncResult> {
  const status: ConnectLinkStatus = failure === "CONNECT_REJECTED" ? "revoked" : "error";
  await db.orm.public.ConnectLink.where({ id: link.id }).update({ status, error: failure, checkedAt: new Date(now) });
  if (status === "revoked" && link.status !== "revoked") {
    await db.orm.public.ConnectAccount.where({ linkId: link.id }).updateAndCount({ status: "expired" });
    forgetConnectLink(link.id);
    forgetConnectAccounts();
    notifyLive("limits");
  }
  if (link.status !== status) logger.warn("connect.link_failed", { link: link.id, failure });
  return { status, failure, added: 0, removed: 0, changed: 0 };
}

export async function withLinkLease<T>(linkId: string, work: () => Promise<T>): Promise<T | null> {
  for (let attempt = 0; attempt < LEASE_ATTEMPTS; attempt++) {
    const lease = await acquireLease(leaseKey(linkId), SYNC_LEASE_MS);
    if (lease) {
      try {
        return await work();
      } finally {
        await releaseLease(leaseKey(linkId), lease);
      }
    }
    await sleep(LEASE_RETRY_MS);
  }
  return null;
}

export async function syncLeasedLink(linkId: string, actor: string, options: ConnectSyncOptions = {}): Promise<ConnectSyncResult | null> {
  const link = await db.orm.public.ConnectLink.where({ id: linkId })
    .select(...LINK_SYNC_FIELDS)
    .first();
  if (!link) return null;
  const read = await readLinkState(link);
  return read.ok ? applyConnectState(link, read.state, actor, options) : recordFailure(link, read.failure, Date.now());
}

export async function syncConnectLink(linkId: string, actor: string): Promise<ConnectSyncResult | null> {
  const lease = await acquireLease(leaseKey(linkId), SYNC_LEASE_MS);
  if (!lease) return null;
  try {
    return await syncLeasedLink(linkId, actor);
  } finally {
    await releaseLease(leaseKey(linkId), lease);
  }
}

export async function syncLinks(linkIds: string[], sync: (linkId: string) => Promise<ConnectSyncResult | null>): Promise<number> {
  let synced = 0;
  for (let i = 0; i < linkIds.length; i += SYNC_CONCURRENCY) {
    const results = await Promise.all(
      linkIds.slice(i, i + SYNC_CONCURRENCY).map((linkId) =>
        sync(linkId).catch((err: unknown) => {
          logger.warn("connect.link_sync_failed", { link: linkId, ...errorFields(err) });
          return null;
        }),
      ),
    );
    synced += results.filter((result) => result?.status === "active").length;
  }
  return synced;
}

export async function syncDueConnectLinks(now = Date.now(), gapMs = CONNECT_SYNC_MS): Promise<number> {
  const due = await db.orm.public.ConnectLink.where((link, { fns }) =>
    fns.or(
      link.checkedAt.isNull(),
      fns.and(link.status.neq("revoked"), link.checkedAt.lte(new Date(now - gapMs))),
      fns.and(link.status.eq("revoked"), link.checkedAt.lte(new Date(now - Math.max(gapMs, CONNECT_REVOKED_RETRY_MS)))),
    ),
  )
    .select("id")
    .orderBy((link) => link.checkedAt.asc({ nulls: "first" }))
    .limit(SWEEP_BATCH)
    .all();
  return syncLinks(
    due.map((link) => link.id),
    (linkId) => syncConnectLink(linkId, "worker"),
  );
}
