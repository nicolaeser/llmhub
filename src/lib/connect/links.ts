import "server-only";
import prisma from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { claimConnectInvite, hubUrlAllowed, readConnectState } from "@/lib/connect/link-client";
import { applyConnectState, removeLinkAccounts, syncConnectLink, withLinkLease } from "@/lib/connect/link-sync";
import { CONNECT_USAGE_DAYS, connectAccountStatus, parseConnectInvite } from "@/lib/connect/protocol";
import { connectShareViews, shareableAccounts } from "@/lib/connect/shares";
import { accountUsage, totalUsage, usageSince } from "@/lib/connect/usage";
import { digest, seal } from "@/lib/crypto";
import { env } from "@/lib/env";
import { forgetConnectLink } from "@/lib/gateway/upstreams/connect";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { connectJoinSchema, connectLinkUpdateSchema } from "@/schemas/connect";
import type {
  ConnectLinkAccountView,
  ConnectLinkStatus,
  ConnectLinkView,
  ConnectPage,
  ConnectSyncOutcome,
  ConnectUsage,
} from "@/types/connect";

const LIST_LIMIT = 200;
const LINK_STATUSES: readonly ConnectLinkStatus[] = ["active", "error", "revoked"];

const LINK_SELECT = {
  id: true,
  label: true,
  baseUrl: true,
  token: true,
  internal: true,
  status: true,
  error: true,
  hostName: true,
  hostVersion: true,
  hostPaused: true,
  usageCeiling: true,
  syncedAt: true,
  checkedAt: true,
  createdAt: true,
  accounts: {
    select: {
      providerId: true,
      remoteId: true,
      account: true,
      plan: true,
      status: true,
      provider: { select: { kind: true, enabled: true } },
    },
    orderBy: { createdAt: "asc" },
  },
} as const;

type LinkRow = NonNullable<Awaited<ReturnType<typeof findLink>>>;

function findLink(id: string) {
  return prisma.connectLink.findUnique({ where: { id }, select: LINK_SELECT });
}

function linkStatus(value: string): ConnectLinkStatus {
  return LINK_STATUSES.find((status) => status === value) ?? "error";
}

function hostOf(baseUrl: string): string {
  return URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;
}

function linkView(row: LinkRow, usageOf: (providerId: string) => ConnectUsage): ConnectLinkView {
  const accounts: ConnectLinkAccountView[] = row.accounts.flatMap((account) => {
    const { kind } = account.provider;
    if (!isSignInKind(kind)) return [];
    return [
      {
        providerId: account.providerId,
        remoteId: account.remoteId,
        kind,
        account: account.account,
        plan: account.plan,
        status: connectAccountStatus(account.status),
        enabled: account.provider.enabled,
        usage: usageOf(account.providerId),
      },
    ];
  });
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
    syncedAt: row.syncedAt?.toISOString() ?? null,
    checkedAt: row.checkedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    accounts,
    usage: totalUsage(accounts.map((account) => account.usage)),
  };
}

async function viewOf(row: LinkRow): Promise<ConnectLinkView> {
  return linkView(row, await accountUsage(row.accounts.map((account) => account.providerId), usageSince()));
}

async function linkViews(): Promise<ConnectLinkView[]> {
  const rows = await prisma.connectLink.findMany({ select: LINK_SELECT, orderBy: { createdAt: "desc" }, take: LIST_LIMIT });
  const usageOf = await accountUsage(
    rows.flatMap((row) => row.accounts.map((account) => account.providerId)),
    usageSince(),
  );
  return rows
    .map((row) => linkView(row, usageOf))
    .sort((a, b) => LINK_STATUSES.indexOf(a.status) - LINK_STATUSES.indexOf(b.status));
}

export async function loadConnectPage(): Promise<ConnectPage> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_READ);
  const [shares, links, shareable] = await Promise.all([connectShareViews(), linkViews(), shareableAccounts()]);
  return {
    shares,
    links,
    shareable,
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
  if (await prisma.connectShare.findUnique({ where: { tokenHash: inviteHash }, select: { id: true } })) {
    throw new Error("CONNECT_SELF");
  }
  if (await prisma.connectLink.findFirst({ where: { inviteHash }, select: { id: true } })) throw new Error("CONNECT_DUPLICATE");
  const claim = await claimConnectInvite({ baseUrl: invite.url, invite: invite.token, internal: input.internal });
  if (!claim.ok) throw new Error(claim.failure);
  const read = await readConnectState({ baseUrl: invite.url, token: claim.secret, internal: input.internal });
  if (!read.ok) throw new Error(read.failure);
  const created = await prisma.connectLink.create({
    data: {
      label: input.label || read.state.hub.name || hostOf(invite.url),
      baseUrl: invite.url,
      token: seal(claim.secret),
      inviteHash,
      internal: input.internal,
      createdById: session.user.id,
    },
    select: { id: true, label: true, baseUrl: true, token: true, internal: true, status: true },
  });
  await writeAudit({
    actor: session.user.id,
    action: "connect_link.create",
    objectType: "connect_link",
    objectId: created.id,
    after: { label: created.label, host: hostOf(created.baseUrl), internal: created.internal },
  });
  const result = await applyConnectState(created, read.state, session.user.id);
  const row = await findLink(created.id);
  if (!row) throw new Error("NOT_FOUND");
  return { link: await viewOf(row), result };
}

export async function syncConnectLinkNow(id: string): Promise<ConnectSyncOutcome> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  if (!(await prisma.connectLink.findUnique({ where: { id }, select: { id: true } }))) throw new Error("NOT_FOUND");
  const result = await syncConnectLink(id, session.user.id);
  const row = await findLink(id);
  if (!row) throw new Error("NOT_FOUND");
  return { link: await viewOf(row), result };
}

export async function renameConnectLink(raw: unknown): Promise<ConnectLinkView> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectLinkUpdateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const existing = await findLink(parsed.data.id);
  if (!existing) throw new Error("NOT_FOUND");
  const row = await prisma.connectLink.update({
    where: { id: existing.id },
    data: { label: parsed.data.label },
    select: LINK_SELECT,
  });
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

export async function deleteConnectLink(id: string): Promise<{ id: string; removed: string[] }> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await findLink(id);
  if (!existing) throw new Error("NOT_FOUND");
  const removed = await withLinkLease(existing.id, async () => {
    const accounts = await prisma.connectAccount.findMany({ where: { linkId: existing.id }, select: { providerId: true } });
    await removeLinkAccounts(existing, session.user.id, "disconnected");
    await prisma.connectLink.deleteMany({ where: { id: existing.id } });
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
