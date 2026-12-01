import "server-only";
import { randomBytes } from "node:crypto";
import prisma from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { requireStepUp } from "@/lib/auth/second-factor";
import { connectInvite } from "@/lib/connect/protocol";
import { newConnectToken } from "@/lib/connect/share-claim";
import { purgeShareActivity, SHARE_DELETE_ACTION } from "@/lib/connect/share-purge";
import { sharedStatus } from "@/lib/connect/share-state";
import { keyAccountUsage, totalUsage, usageSince } from "@/lib/connect/usage";
import { digest, randomToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { connectShareCreateSchema, connectShareTokenSchema, connectShareUpdateSchema } from "@/schemas/connect";
import type { ConnectShareAccountView, ConnectShareCreated, ConnectShareView, ConnectUsage, ShareableAccount } from "@/types/connect";

const LIST_LIMIT = 200;

const ACCOUNT_SELECT = {
  id: true,
  name: true,
  kind: true,
  enabled: true,
  login: { select: { account: true, plan: true, status: true } },
} as const;

const SHARE_SELECT = {
  id: true,
  label: true,
  enabled: true,
  usageCeiling: true,
  keyId: true,
  peerName: true,
  peerVersion: true,
  lastSeenAt: true,
  confirmedAt: true,
  refusedAt: true,
  refusedPeer: true,
  createdAt: true,
  createdById: true,
  accounts: { select: { provider: { select: ACCOUNT_SELECT } }, orderBy: { createdAt: "asc" } },
} as const;

type ShareRow = NonNullable<Awaited<ReturnType<typeof findShare>>>;

function findShare(id: string) {
  return prisma.connectShare.findUnique({ where: { id }, select: SHARE_SELECT });
}

function keyAlias(label: string): string {
  return `LLM Hub Connect: ${label}`;
}

function shareAudit(row: ShareRow) {
  return {
    label: row.label,
    enabled: row.enabled,
    usageCeiling: row.usageCeiling,
    keyId: row.keyId,
    accounts: row.accounts.map((account) => account.provider.id),
  };
}

function accountViews(
  row: ShareRow,
  usageOf: (keyId: string, providerId: string) => ConnectUsage,
): ConnectShareAccountView[] {
  return row.accounts.flatMap(({ provider }) => {
    if (!isSignInKind(provider.kind) || !provider.login) return [];
    return [
      {
        providerId: provider.id,
        kind: provider.kind,
        name: provider.name,
        account: provider.login.account,
        plan: provider.login.plan,
        status: sharedStatus(row, provider),
        usage: usageOf(row.keyId, provider.id),
      },
    ];
  });
}

function shareView(
  row: ShareRow,
  names: Map<string, string>,
  usageOf: (keyId: string, providerId: string) => ConnectUsage,
): ConnectShareView {
  const accounts = accountViews(row, usageOf);
  return {
    id: row.id,
    label: row.label,
    enabled: row.enabled,
    usageCeiling: row.usageCeiling,
    keyId: row.keyId,
    peerName: row.peerName,
    peerVersion: row.peerVersion,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    claimed: row.confirmedAt !== null,
    refusedAt: row.refusedAt?.toISOString() ?? null,
    refusedPeer: row.refusedPeer,
    createdAt: row.createdAt.toISOString(),
    createdBy: names.get(row.createdById) ?? "",
    accounts,
    usage: totalUsage(accounts.map((account) => account.usage)),
  };
}

async function creatorNames(ids: string[]): Promise<Map<string, string>> {
  const known = [...new Set(ids.filter(Boolean))];
  if (!known.length) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: known } }, select: { id: true, username: true } });
  return new Map(users.map((user) => [user.id, user.username]));
}

async function viewOf(row: ShareRow): Promise<ConnectShareView> {
  const [names, usageOf] = await Promise.all([creatorNames([row.createdById]), keyAccountUsage([row.keyId], usageSince())]);
  return shareView(row, names, usageOf);
}

export async function connectShareViews(): Promise<ConnectShareView[]> {
  const rows = await prisma.connectShare.findMany({ select: SHARE_SELECT, orderBy: { createdAt: "desc" }, take: LIST_LIMIT });
  const [names, usageOf] = await Promise.all([
    creatorNames(rows.map((row) => row.createdById)),
    keyAccountUsage(rows.map((row) => row.keyId), usageSince()),
  ]);
  return rows.map((row) => shareView(row, names, usageOf));
}

export async function shareableAccounts(): Promise<ShareableAccount[]> {
  const rows = await prisma.providerConnection.findMany({
    where: { login: { isNot: null }, connect: { is: null } },
    select: ACCOUNT_SELECT,
    orderBy: { createdAt: "asc" },
  });
  return rows.flatMap((provider) => {
    if (!isSignInKind(provider.kind) || !provider.login) return [];
    return [
      {
        providerId: provider.id,
        kind: provider.kind,
        name: provider.name,
        account: provider.login.account,
        plan: provider.login.plan,
        status: sharedStatus({ enabled: true }, provider),
      },
    ];
  });
}

async function ownAccounts(ids: string[]): Promise<string[]> {
  const wanted = [...new Set(ids)];
  const rows = await prisma.providerConnection.findMany({
    where: { id: { in: wanted }, login: { isNot: null }, connect: { is: null } },
    select: { id: true, kind: true },
  });
  if (rows.length !== wanted.length || !rows.every((row) => isSignInKind(row.kind))) throw new Error("ACCOUNT_NOT_FOUND");
  return wanted;
}

export async function createConnectShare(raw: unknown): Promise<ConnectShareCreated> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectShareCreateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  const accountIds = await ownAccounts(input.accountIds);
  await requireStepUp(session.user.id, input.code);
  const { token, hash } = newConnectToken();
  const row = await prisma.connectShare.create({
    data: {
      label: input.label,
      tokenHash: hash,
      usageCeiling: input.usageCeiling,
      createdById: session.user.id,
      key: {
        create: {
          hash: digest(randomToken()),
          prefix: `lhc-${randomBytes(4).toString("hex")}`,
          keyAlias: keyAlias(input.label),
          logContent: false,
        },
      },
      accounts: { create: accountIds.map((providerId) => ({ providerId })) },
    },
    select: SHARE_SELECT,
  });
  await writeAudit({
    actor: session.user.id,
    action: "connect_share.create",
    objectType: "connect_share",
    objectId: row.id,
    after: shareAudit(row),
  });
  return { share: await viewOf(row), invite: connectInvite(env.NEXT_PUBLIC_APP_URL, token) };
}

export async function updateConnectShare(raw: unknown): Promise<ConnectShareView> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectShareUpdateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  const existing = await findShare(input.id);
  if (!existing) throw new Error("NOT_FOUND");
  const accountIds = await ownAccounts(input.accountIds);
  const row = await prisma.connectShare.update({
    where: { id: existing.id },
    data: {
      label: input.label,
      enabled: input.enabled,
      usageCeiling: input.usageCeiling,
      key: { update: { keyAlias: keyAlias(input.label) } },
      accounts: {
        deleteMany: { providerId: { notIn: accountIds } },
        createMany: { data: accountIds.map((providerId) => ({ providerId })), skipDuplicates: true },
      },
    },
    select: SHARE_SELECT,
  });
  forgetConnectShares();
  await writeAudit({
    actor: session.user.id,
    action: "connect_share.update",
    objectType: "connect_share",
    objectId: row.id,
    before: shareAudit(existing),
    after: shareAudit(row),
  });
  return viewOf(row);
}

export async function renewConnectShareToken(raw: unknown): Promise<ConnectShareCreated> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectShareTokenSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const existing = await findShare(parsed.data.id);
  if (!existing) throw new Error("NOT_FOUND");
  await requireStepUp(session.user.id, parsed.data.code);
  const { token, hash } = newConnectToken();
  const row = await prisma.connectShare.update({
    where: { id: existing.id },
    data: { tokenHash: hash, secretHash: null, claimedAt: null, confirmedAt: null, refusedAt: null, refusedPeer: "" },
    select: SHARE_SELECT,
  });
  forgetConnectShares();
  await writeAudit({
    actor: session.user.id,
    action: "connect_share.token_renew",
    objectType: "connect_share",
    objectId: row.id,
    after: { label: row.label },
  });
  return { share: await viewOf(row), invite: connectInvite(env.NEXT_PUBLIC_APP_URL, token) };
}

export async function deleteConnectShare(id: string): Promise<{ id: string }> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await findShare(id);
  if (!existing) throw new Error("NOT_FOUND");
  await prisma.virtualKey.delete({ where: { id: existing.keyId } });
  forgetConnectShares();
  await writeAudit({
    actor: session.user.id,
    action: SHARE_DELETE_ACTION,
    objectType: "connect_share",
    objectId: existing.id,
    before: shareAudit(existing),
  });
  await purgeShareActivity([existing.keyId]).catch((err: unknown) => {
    logger.warn("connect.share_purge_failed", { share: existing.id, ...errorFields(err) });
  });
  return { id: existing.id };
}
