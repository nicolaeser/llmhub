import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import prisma from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { isPrismaCode } from "@/lib/auth/errors";
import { readLinkState } from "@/lib/connect/link-client";
import { connectBaseUrl } from "@/lib/connect/protocol";
import { scheduleCatalogTask } from "@/lib/gateway/catalog/catalog-tasks";
import { reactivateAccount } from "@/lib/gateway/routing/account-reactivation";
import { forgetConnectAccounts } from "@/lib/gateway/routing/connect-accounts";
import { forgetConnectLink } from "@/lib/gateway/upstreams/connect";
import { storeProviderModels } from "@/lib/gateway/upstreams/discovery";
import { storeSharedLimits } from "@/lib/gateway/upstreams/limit-store";
import { PROVIDER_CATALOG } from "@/lib/gateway/upstreams/provider-kinds";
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
const SWEEP_CONCURRENCY = 4;

const LINK_SELECT = { id: true, label: true, baseUrl: true, token: true, internal: true, status: true } as const;

type LinkRow = { id: string; label: string; baseUrl: string; token: string; internal: boolean; status: string };

function leaseKey(linkId: string): string {
  return `connect_link_sync:${linkId}`;
}

export function connectSyncPlan(
  existing: { providerId: string; remoteId: string }[],
  accounts: ConnectStateAccount[],
): ConnectSyncPlan {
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
  return PROVIDER_CATALOG.find((spec) => spec.kind === account.kind)?.name ?? account.kind;
}

async function addAccount(link: LinkRow, account: ConnectStateAccount, actor: string, now: number): Promise<boolean> {
  let providerId: string;
  try {
    const row = await prisma.providerConnection.create({
      data: {
        name: accountName(account),
        kind: account.kind,
        baseUrl: connectBaseUrl(link.baseUrl),
        newModels: "active",
        discovered: account.models,
        connect: {
          create: {
            linkId: link.id,
            remoteId: account.id,
            account: account.account,
            plan: account.plan,
            status: account.status,
          },
        },
      },
      select: { id: true },
    });
    providerId = row.id;
  } catch (err) {
    if (isPrismaCode(err, "P2002")) return false;
    throw err;
  }
  await storeSharedLimits(providerId, account.limits, now);
  await writeAudit({
    actor,
    action: "connect_link.account_added",
    objectType: "provider",
    objectId: providerId,
    after: { link: link.id, label: link.label, kind: account.kind, account: account.account, models: account.models.length },
  });
  await scheduleCatalogTask({ task: "provider", providerId });
  return true;
}

async function updateAccount(providerId: string, account: ConnectStateAccount, actor: string, now: number): Promise<boolean> {
  const row = await prisma.providerConnection.findUnique({
    where: { id: providerId },
    include: { connect: { select: { account: true, plan: true, status: true } } },
  });
  if (!row?.connect) return false;
  const { connect, ...provider } = row;
  let changed = false;
  if (connect.account !== account.account || connect.plan !== account.plan || connect.status !== account.status) {
    await prisma.connectAccount.update({
      where: { providerId },
      data: { account: account.account, plan: account.plan, status: account.status },
    });
    if (account.status === "active" && connect.status !== "active") await reactivateAccount(providerId);
    changed = true;
  }
  const modelsChanged =
    now - provider.updatedAt.getTime() >= CONNECT_MODELS_GAP_MS && (await updateModels(provider, account, actor));
  const stored = await storeSharedLimits(providerId, account.limits, now);
  return changed || modelsChanged || stored;
}

async function updateModels(provider: ProviderSyncRecord, account: ConnectStateAccount, actor: string): Promise<boolean> {
  const { diff } = await storeProviderModels(provider, account.models, actor, { allowEmpty: true });
  if (diff.removed.length) {
    await prisma.deployment.deleteMany({ where: { providerId: provider.id, model: { in: diff.removed } } });
    await prisma.catalogEntry.deleteMany({ where: { providerId: provider.id, upstreamId: { in: diff.removed } } });
  }
  if (diff.changed) await scheduleCatalogTask({ task: "provider", providerId: provider.id });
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
  const rows = await prisma.connectAccount.findMany({ where: { linkId: link.id }, select: { providerId: true } });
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
  now = Date.now(),
): Promise<ConnectSyncResult> {
  const existing = await prisma.connectAccount.findMany({
    where: { linkId: link.id },
    select: { providerId: true, remoteId: true },
  });
  const plan = connectSyncPlan(existing, state.accounts);
  let added = 0;
  let changed = 0;
  for (const account of plan.create) {
    if (await addAccount(link, account, actor, now)) added += 1;
  }
  for (const entry of plan.update) {
    if (await updateAccount(entry.providerId, entry.account, actor, now)) changed += 1;
  }
  for (const providerId of plan.remove) await removeAccount(link, providerId, actor, "unshared");
  if (plan.remove.length) await scheduleCatalogTask({ task: "rebuild" });
  await prisma.connectLink.update({
    where: { id: link.id },
    data: {
      status: "active",
      error: "",
      hostName: state.hub.name,
      hostVersion: state.hub.version,
      hostPaused: !state.share.enabled,
      usageCeiling: state.share.usageCeiling,
      syncedAt: new Date(now),
      checkedAt: new Date(now),
    },
  });
  if (link.status !== "active") forgetConnectLink(link.id);
  if (added || changed || plan.remove.length || link.status !== "active") {
    forgetConnectAccounts();
    notifyLive("limits");
  }
  return { status: "active", failure: null, added, removed: plan.remove.length, changed };
}

async function recordFailure(link: LinkRow, failure: ConnectFetchFailure, now: number): Promise<ConnectSyncResult> {
  const status: ConnectLinkStatus = failure === "CONNECT_REJECTED" ? "revoked" : "error";
  await prisma.connectLink.update({
    where: { id: link.id },
    data: { status, error: failure, checkedAt: new Date(now) },
  });
  if (status === "revoked" && link.status !== "revoked") {
    await prisma.connectAccount.updateMany({ where: { linkId: link.id }, data: { status: "expired" } });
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

export async function syncConnectLink(linkId: string, actor: string, now = Date.now()): Promise<ConnectSyncResult | null> {
  const lease = await acquireLease(leaseKey(linkId), SYNC_LEASE_MS, now);
  if (!lease) return null;
  try {
    const link = await prisma.connectLink.findUnique({ where: { id: linkId }, select: LINK_SELECT });
    if (!link) return null;
    const read = await readLinkState(link);
    return read.ok ? await applyConnectState(link, read.state, actor, now) : await recordFailure(link, read.failure, now);
  } finally {
    await releaseLease(leaseKey(linkId), lease);
  }
}

export async function syncDueConnectLinks(now = Date.now(), gapMs = CONNECT_SYNC_MS): Promise<number> {
  const due = await prisma.connectLink.findMany({
    where: {
      OR: [
        { checkedAt: null },
        { status: { not: "revoked" }, checkedAt: { lte: new Date(now - gapMs) } },
        { status: "revoked", checkedAt: { lte: new Date(now - Math.max(gapMs, CONNECT_REVOKED_RETRY_MS)) } },
      ],
    },
    select: { id: true },
    orderBy: { checkedAt: { sort: "asc", nulls: "first" } },
    take: SWEEP_BATCH,
  });
  let synced = 0;
  for (let i = 0; i < due.length; i += SWEEP_CONCURRENCY) {
    const batch = due.slice(i, i + SWEEP_CONCURRENCY);
    const results = await Promise.all(
      batch.map((link) =>
        syncConnectLink(link.id, "worker").catch((err: unknown) => {
          logger.warn("connect.link_sync_failed", { link: link.id, ...errorFields(err) });
          return null;
        }),
      ),
    );
    synced += results.filter((result) => result?.status === "active").length;
  }
  return synced;
}
