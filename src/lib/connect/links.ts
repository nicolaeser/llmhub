import "server-only";
import db from "@/lib/db/prisma";
import type { ResultType } from "@/lib/db/types";
import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { claimConnectInvite, hubUrlAllowed, readConnectState } from "@/lib/connect/link-client";
import { applyConnectState, LINK_SYNC_FIELDS, removeLinkAccounts, syncConnectLink, withLinkLease } from "@/lib/connect/link-sync";
import { refreshAllConnectLinks, refreshConnectLink } from "@/lib/connect/model-refresh";
import { CONNECT_USAGE_DAYS, connectAccountStatus, holdReason, hostLogging, parseConnectInvite } from "@/lib/connect/protocol";
import { connectShareViews, shareableAccounts } from "@/lib/connect/shares";
import { accountUsage, totalUsage, usageSince } from "@/lib/connect/usage";
import { digest, seal } from "@/lib/crypto";
import { env } from "@/lib/env";
import { reactivateAccount } from "@/lib/gateway/routing/account-reactivation";
import { forgetConnectAccounts } from "@/lib/gateway/routing/connect-accounts";
import { forgetConnectLink } from "@/lib/gateway/upstreams/connect";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { getEnterprise } from "@/lib/settings/enterprise";
import { connectJoinSchema, connectLinkLoggingSchema, connectLinkUpdateSchema } from "@/schemas/connect";
import type {
  ConnectLinkAccountView,
  ConnectLinkStatus,
  ConnectLinkView,
  ConnectPage,
  ConnectSyncAllOutcome,
  ConnectSyncOutcome,
  ConnectUsage,
} from "@/types/connect";

const LIST_LIMIT = 200;
const LINK_STATUSES: readonly ConnectLinkStatus[] = ["active", "error", "revoked"];

function links() {
  return db.orm.public.ConnectLink.select(
    "id",
    "label",
    "baseUrl",
    "token",
    "internal",
    "status",
    "error",
    "hostName",
    "hostVersion",
    "hostPaused",
    "hostLogsContent",
    "hostInspectsPii",
    "requireNoLogging",
    "requireNoPii",
    "usageCeiling",
    "syncedAt",
    "checkedAt",
    "createdAt",
  ).include("accounts", (accounts) =>
    accounts
      .select("providerId", "remoteId", "account", "plan", "status")
      .include("provider", (provider) => provider.select("kind", "enabled"))
      .orderBy((account) => account.createdAt.asc()),
  );
}

type LinkRow = ResultType<ReturnType<typeof links>>;

function findLink(id: string) {
  return links().where({ id }).first();
}

function linkStatus(value: string): ConnectLinkStatus {
  return LINK_STATUSES.find((status) => status === value) ?? "error";
}

function hostOf(baseUrl: string): string {
  return URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;
}

function linkView(row: LinkRow, usageOf: (providerId: string) => ConnectUsage): ConnectLinkView {
  const accounts: ConnectLinkAccountView[] = row.accounts.flatMap((account) => {
    if (!account.provider) return [];
    const { kind } = account.provider;
    return [
      {
        providerId: account.providerId,
        remoteId: account.remoteId,
        kind,
        pool: isSignInKind(kind) ? "subscription" : "api",
        account: account.account,
        plan: account.plan,
        status: connectAccountStatus(account.status),
        enabled: account.provider.enabled,
        usage: usageOf(account.providerId),
      },
    ];
  });
  const reason = holdReason(row);
  return {
    id: row.id,
    label: row.label,
    host: hostOf(row.baseUrl),
    internal: row.internal,
    status: linkStatus(row.status),
    error: row.error,
    hostName: row.hostName,
    hostVersion: row.hostVersion,
    usageCeiling: row.usageCeiling,
    paused: row.hostPaused,
    logging: hostLogging(row.hostLogsContent),
    pii: hostLogging(row.hostInspectsPii),
    requireNoLogging: row.requireNoLogging,
    requireNoPii: row.requireNoPii,
    held: reason !== "none",
    holdReason: reason,
    syncedAt: row.syncedAt?.toISOString() ?? null,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    accounts,
    usage: totalUsage(accounts.map((account) => account.usage)),
  };
}

async function viewOf(row: LinkRow): Promise<ConnectLinkView> {
  return linkView(
    row,
    await accountUsage(
      row.accounts.map((account) => account.providerId),
      usageSince(),
    ),
  );
}

async function linkViews(): Promise<ConnectLinkView[]> {
  const rows = await links()
    .orderBy((link) => link.createdAt.desc())
    .limit(LIST_LIMIT)
    .all();
  const usageOf = await accountUsage(
    rows.flatMap((row) => row.accounts.map((account) => account.providerId)),
    usageSince(),
  );
  return rows.map((row) => linkView(row, usageOf)).sort((a, b) => LINK_STATUSES.indexOf(a.status) - LINK_STATUSES.indexOf(b.status));
}

export async function loadConnectPage(): Promise<ConnectPage> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_READ);
  const [shares, links, shareable, enterprise] = await Promise.all([connectShareViews(), linkViews(), shareableAccounts(), getEnterprise()]);
  return {
    shares,
    links,
    shareable,
    gatewayLogs: enterprise.log_content !== false,
    platformPii: Boolean(enterprise.pii?.enabled),
    usageDays: CONNECT_USAGE_DAYS,
    appUrl: env.NEXT_PUBLIC_APP_URL,
    canManage: hasPerm(session.permissions, PERMISSIONS.PROVIDERS_MANAGE),
  };
}

export async function joinConnectLink(raw: unknown): Promise<ConnectSyncOutcome> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectJoinSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  const invite = parseConnectInvite(input.invite);
  if (!invite) throw new Error("CONNECT_INVITE_INVALID");
  if (!hubUrlAllowed(invite.url, input.internal)) throw new Error("CONNECT_URL_BLOCKED");
  const inviteHash = digest(invite.token);
  if (await db.orm.public.ConnectShare.where({ tokenHash: inviteHash }).select("id").first()) {
    throw new Error("CONNECT_SELF");
  }
  if (await db.orm.public.ConnectLink.where({ inviteHash }).select("id").first()) throw new Error("CONNECT_DUPLICATE");
  const claim = await claimConnectInvite({ baseUrl: invite.url, invite: invite.token, internal: input.internal });
  if (!claim.ok) throw new Error(claim.failure);
  const read = await readConnectState({
    baseUrl: invite.url,
    token: claim.secret,
    internal: input.internal,
    requireNoLogging: input.requireNoLogging,
    requireNoPii: input.requireNoPii,
  });
  if (!read.ok) throw new Error(read.failure);
  const created = await db.orm.public.ConnectLink.select(...LINK_SYNC_FIELDS).create({
    label: input.label || read.state.hub.name || hostOf(invite.url),
    baseUrl: invite.url,
    token: seal(claim.secret),
    inviteHash,
    internal: input.internal,
    requireNoLogging: input.requireNoLogging,
    requireNoPii: input.requireNoPii,
    createdById: session.user.id,
  });
  await writeAudit({
    actor: session.user.id,
    action: "connect_link.create",
    objectType: "connect_link",
    objectId: created.id,
    after: {
      label: created.label,
      host: hostOf(created.baseUrl),
      internal: created.internal,
      requireNoLogging: created.requireNoLogging,
      requireNoPii: created.requireNoPii,
    },
  });
  const result = await applyConnectState(created, read.state, session.user.id);
  const row = await findLink(created.id);
  if (!row) throw new Error("NOT_FOUND");
  return { link: await viewOf(row), result };
}

export async function syncConnectLinkNow(id: string): Promise<ConnectSyncOutcome> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  if (!(await db.orm.public.ConnectLink.where({ id }).select("id").first())) throw new Error("NOT_FOUND");
  const result = await refreshConnectLink(id, session.user.id);
  const row = await findLink(id);
  if (!row) throw new Error("NOT_FOUND");
  return { link: await viewOf(row), result };
}

export async function syncAllConnectLinksNow(): Promise<ConnectSyncAllOutcome> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const totals = await refreshAllConnectLinks(session.user.id);
  return { ...totals, links: await linkViews() };
}

export async function renameConnectLink(raw: unknown): Promise<ConnectLinkView> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectLinkUpdateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const existing = await findLink(parsed.data.id);
  if (!existing) throw new Error("NOT_FOUND");
  const renamed = await db.orm.public.ConnectLink.where({ id: existing.id }).update({ label: parsed.data.label });
  const row = renamed ? await findLink(existing.id) : null;
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "connect_link.update",
    objectType: "connect_link",
    objectId: row.id,
    before: { label: existing.label },
    after: { label: row.label },
  });
  return viewOf(row);
}

export async function setConnectLinkLogging(raw: unknown): Promise<ConnectSyncOutcome> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectLinkLoggingSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const existing = await findLink(parsed.data.id);
  if (!existing) throw new Error("NOT_FOUND");
  const requireNoLogging = parsed.data.requireNoLogging ?? existing.requireNoLogging;
  const requireNoPii = parsed.data.requireNoPii ?? existing.requireNoPii;
  if (existing.requireNoLogging !== requireNoLogging || existing.requireNoPii !== requireNoPii) {
    const updated = await db.orm.public.ConnectLink.where({ id: existing.id }).update({ requireNoLogging, requireNoPii });
    if (!updated) throw new Error("NOT_FOUND");
    forgetConnectAccounts();
    const relaxed = (existing.requireNoLogging && !requireNoLogging) || (existing.requireNoPii && !requireNoPii);
    if (relaxed) {
      for (const account of existing.accounts) {
        if (account.status === "active") await reactivateAccount(account.providerId);
      }
    }
    await writeAudit({
      actor: session.user.id,
      action: "connect_link.update",
      objectType: "connect_link",
      objectId: existing.id,
      before: { requireNoLogging: existing.requireNoLogging, requireNoPii: existing.requireNoPii },
      after: { requireNoLogging, requireNoPii, label: existing.label },
    });
  }
  const result = await syncConnectLink(existing.id, session.user.id);
  const row = await findLink(existing.id);
  if (!row) throw new Error("NOT_FOUND");
  return { link: await viewOf(row), result };
}

export async function deleteConnectLink(id: string): Promise<{ id: string; removed: string[] }> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await findLink(id);
  if (!existing) throw new Error("NOT_FOUND");
  const removed = await withLinkLease(existing.id, async () => {
    const accounts = await db.orm.public.ConnectAccount.where({ linkId: existing.id }).select("providerId").all();
    await removeLinkAccounts(existing, session.user.id, "disconnected");
    await db.orm.public.ConnectLink.where({ id: existing.id }).deleteAndCount();

    return accounts.map((account) => account.providerId);
  });
  if (!removed) throw new Error("CONFLICT");
  forgetConnectLink(existing.id);
  await writeAudit({
    actor: session.user.id,
    action: "connect_link.delete",
    objectType: "connect_link",
    objectId: existing.id,
    before: { label: existing.label, host: hostOf(existing.baseUrl), accounts: removed.length },
  });
  return { id: existing.id, removed };
}
