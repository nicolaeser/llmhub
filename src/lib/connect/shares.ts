import "server-only";
import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import type { ResultType } from "@/lib/db/types";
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
import { getEnterprise, policyLayer } from "@/lib/settings/enterprise";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { connectShareCreateSchema, connectShareTokenSchema, connectShareUpdateSchema } from "@/schemas/connect";
import type { ConnectShareAccountView, ConnectShareCreated, ConnectShareView, ConnectUsage, ShareableAccount } from "@/types/connect";

const LIST_LIMIT = 200;

function shares() {
  return db.orm.public.ConnectShare.select(
    "id",
    "label",
    "enabled",
    "usageCeiling",
    "keyId",
    "peerName",
    "peerVersion",
    "lastSeenAt",
    "confirmedAt",
    "refusedAt",
    "refusedPeer",
    "peerNoLogging",
    "peerNoPii",
    "createdAt",
    "createdById",
  )
    .include("key", (key) => key.select("logContent"))
    .include("accounts", (accounts) =>
      accounts
        .select("providerId")
        .include("provider", (provider) =>
          provider.select("id", "name", "kind", "enabled").include("login", (login) => login.select("account", "plan", "status")),
        )
        .orderBy((account) => account.createdAt.asc()),
    );
}

type ShareRow = ResultType<ReturnType<typeof shares>>;

function findShare(id: string) {
  return shares().where({ id }).first();
}

async function loadShare(id: string): Promise<ShareRow> {
  const row = await findShare(id);
  if (!row) throw new Error("NOT_FOUND");
  return row;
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
    accounts: row.accounts.map((account) => account.providerId),
  };
}

function accountViews(
  row: ShareRow,
  usageOf: (keyId: string, providerId: string) => ConnectUsage,
): ConnectShareAccountView[] {
  return row.accounts.flatMap(({ provider }) => {
    if (!provider || !isSignInKind(provider.kind) || !provider.login) return [];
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
  gatewayLogs: boolean,
  platformPii: boolean,
  piiOverrides: Map<string, boolean>,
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
    logsContent: gatewayLogs && row.key?.logContent !== false,
    inspectsPii: piiOverrides.get(row.keyId) ?? platformPii,
    peerNoLogging: row.peerNoLogging,
    peerNoPii: row.peerNoPii,
    createdAt: row.createdAt.toISOString(),
    createdBy: names.get(row.createdById) ?? "",
    accounts,
    usage: totalUsage(accounts.map((account) => account.usage)),
  };
}

async function keyPiiOverrides(keyIds: string[]): Promise<Map<string, boolean>> {
  const known = [...new Set(keyIds.filter(Boolean))];
  if (!known.length) return new Map();
  const rows = await db.orm.public.PolicyOverride.where((row) => row.keyId.in(known))
    .select("keyId", "pii", "injection", "secrets", "rules")
    .all();
  const map = new Map<string, boolean>();
  for (const row of rows) {
    if (!row.keyId) continue;
    const pii = policyLayer(row).pii;
    if (pii) map.set(row.keyId, pii.enabled);
  }
  return map;
}

async function creatorNames(ids: string[]): Promise<Map<string, string>> {
  const known = [...new Set(ids.filter(Boolean))];
  if (!known.length) return new Map();
  const users = await db.orm.public.User.where((user) => user.id.in(known)).select("id", "username").all();
  return new Map(users.map((user) => [user.id, user.username]));
}

async function viewOf(row: ShareRow): Promise<ConnectShareView> {
  const [names, usageOf, enterprise, piiOverrides] = await Promise.all([
    creatorNames([row.createdById]),
    keyAccountUsage([row.keyId], usageSince()),
    getEnterprise(),
    keyPiiOverrides([row.keyId]),
  ]);
  return shareView(row, names, usageOf, enterprise.log_content !== false, Boolean(enterprise.pii?.enabled), piiOverrides);
}

export async function connectShareViews(): Promise<ConnectShareView[]> {
  const rows = await shares()
    .orderBy((share) => share.createdAt.desc())
    .limit(LIST_LIMIT)
    .all();
  const keyIds = rows.map((row) => row.keyId);
  const [names, usageOf, enterprise, piiOverrides] = await Promise.all([
    creatorNames(rows.map((row) => row.createdById)),
    keyAccountUsage(keyIds, usageSince()),
    getEnterprise(),
    keyPiiOverrides(keyIds),
  ]);
  const gatewayLogs = enterprise.log_content !== false;
  const platformPii = Boolean(enterprise.pii?.enabled);
  return rows.map((row) => shareView(row, names, usageOf, gatewayLogs, platformPii, piiOverrides));
}

export async function shareableAccounts(): Promise<ShareableAccount[]> {
  const rows = await db.orm.public.ProviderConnection.where((provider, { fns }) =>
    fns.and(provider.login.some(), provider.connect.none()),
  )
    .select("id", "name", "kind", "enabled")
    .include("login", (login) => login.select("account", "plan", "status"))
    .orderBy((provider) => provider.createdAt.asc())
    .all();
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
  const rows = wanted.length
    ? await db.orm.public.ProviderConnection.where((provider, { fns }) =>
        fns.and(provider.id.in(wanted), provider.login.some(), provider.connect.none()),
      )
        .select("id", "kind")
        .all()
    : [];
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
  const id = await db.transaction(async (tx) => {
    const key = await tx.orm.public.VirtualKey.create({
      hash: digest(randomToken()),
      prefix: `lhc-${randomBytes(4).toString("hex")}`,
      keyAlias: keyAlias(input.label),
      logContent: false,
    });
    const share = await tx.orm.public.ConnectShare.create({
      label: input.label,
      tokenHash: hash,
      usageCeiling: input.usageCeiling,
      createdById: session.user.id,
      keyId: key.id,
    });
    if (accountIds.length) {
      await tx.orm.public.ConnectShareAccount.createAndCount(accountIds.map((providerId) => ({ shareId: share.id, providerId })));
    }
    return share.id;
  });
  const row = await loadShare(id);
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
  await db.transaction(async (tx) => {
    const updated = await tx.orm.public.ConnectShare.where({ id: existing.id }).update({
      label: input.label,
      enabled: input.enabled,
      usageCeiling: input.usageCeiling,
    });
    if (!updated) throw new Error("NOT_FOUND");
    await tx.orm.public.VirtualKey.where({ id: updated.keyId }).update({ keyAlias: keyAlias(input.label) });
    const linked = tx.orm.public.ConnectShareAccount.where({ shareId: existing.id });
    await (accountIds.length ? linked.where((account) => account.providerId.notIn(accountIds)) : linked).deleteAndCount();
    if (accountIds.length) {
      await tx.orm.public.ConnectShareAccount.createAndCount(
        accountIds.map((providerId) => ({ shareId: existing.id, providerId })),
        { onConflict: "skip" },
      );
    }
  });
  const row = await loadShare(existing.id);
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
  const renewed = await db.orm.public.ConnectShare.where({ id: existing.id }).update({
    tokenHash: hash,
    secretHash: null,
    claimedAt: null,
    confirmedAt: null,
    refusedAt: null,
    refusedPeer: "",
  });
  if (!renewed) throw new Error("NOT_FOUND");
  const row = await loadShare(existing.id);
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
  const deleted = await db.orm.public.VirtualKey.where({ id: existing.keyId }).delete();
  if (!deleted) throw new Error("NOT_FOUND");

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
