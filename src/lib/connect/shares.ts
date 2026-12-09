import "server-only";
import { randomBytes } from "node:crypto";
import db, { type Queryable } from "@/lib/db/prisma";
import type { JsonValue, ResultType } from "@/lib/db/types";
import { writeAudit } from "@/lib/audit";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { requireStepUp } from "@/lib/auth/second-factor";
import { connectInvite } from "@/lib/connect/protocol";
import { newConnectToken } from "@/lib/connect/share-claim";
import { purgeShareActivity, SHARE_DELETE_ACTION } from "@/lib/connect/share-purge";
import { shareBudgetUsage, sharedStatus } from "@/lib/connect/share-state";
import { keyAccountUsage, totalUsage, usageSince } from "@/lib/connect/usage";
import { digest, randomToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { activeBoosts, boostKey } from "@/lib/gateway/billing/billing";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import { getEnterprise, policyLayer } from "@/lib/settings/enterprise";
import { money } from "@/lib/utils/money";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { connectShareCreateSchema, connectShareTokenSchema, connectShareUpdateSchema } from "@/schemas/connect";
import type {
  ConnectBudgetPeriod,
  ConnectShareAccountView,
  ConnectShareCreated,
  ConnectShareView,
  ConnectUsage,
  ShareableAccount,
} from "@/types/connect";

const LIST_LIMIT = 200;
const BUDGET_DURATIONS: Record<ConnectBudgetPeriod, string> = { daily: "1d", weekly: "7d", monthly: "30d" };
const PRIVACY_ONLY = { injection: null, secrets: null, rules: null };

type ShareableProvider = {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  internal: boolean;
  login: { account: string; plan: string; status: string } | null;
};

type KeyLimits = { budget: number; budgetPeriod: ConnectBudgetPeriod; rpm: number; logContent: boolean };

function shares() {
  return db.orm.public.ConnectShare.select(
    "id",
    "label",
    "enabled",
    "usageCeiling",
    "allowApi",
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
    .include("key", (key) =>
      key.select("logContent", "maxBudget", "budgetDuration", "rpmLimit", "spend", "spendResetAt", "createdAt"),
    )
    .include("accounts", (accounts) =>
      accounts
        .select("providerId")
        .include("provider", (provider) =>
          provider
            .select("id", "name", "kind", "enabled", "internal")
            .include("login", (login) => login.select("account", "plan", "status")),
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

function budgetPeriodOf(duration: string): ConnectBudgetPeriod {
  if (duration === BUDGET_DURATIONS.daily) return "daily";
  if (duration === BUDGET_DURATIONS.weekly) return "weekly";
  return "monthly";
}

function keyLimits(row: ShareRow): KeyLimits {
  return {
    budget: money(row.key?.maxBudget ?? 0),
    budgetPeriod: budgetPeriodOf(row.key?.budgetDuration ?? ""),
    rpm: row.key?.rpmLimit ?? 0,
    logContent: row.key?.logContent === true,
  };
}

async function keyBoosts(keyIds: string[], now: Date): Promise<(keyId: string) => number> {
  const boosts = await activeBoosts(
    [...new Set(keyIds.filter(Boolean))].map((id) => ({ kind: "key" as const, id })),
    now,
  );
  return (keyId) => boosts.get(boostKey("key", keyId)) ?? 0;
}

function shareAudit(row: ShareRow, inspectPii: boolean) {
  return {
    label: row.label,
    enabled: row.enabled,
    usageCeiling: row.usageCeiling,
    allowApi: row.allowApi,
    ...keyLimits(row),
    inspectPii,
    keyId: row.keyId,
    accounts: row.accounts.map((account) => account.providerId),
  };
}

function sharedAccount(share: { enabled: boolean; allowApi: boolean }, provider: ShareableProvider): ShareableAccount | null {
  if (isSignInKind(provider.kind)) {
    if (!provider.login) return null;
    return {
      providerId: provider.id,
      kind: provider.kind,
      pool: "subscription",
      name: provider.name,
      account: provider.login.account,
      plan: provider.login.plan,
      status: sharedStatus(share, provider),
    };
  }
  if (!share.allowApi || provider.internal) return null;
  return {
    providerId: provider.id,
    kind: provider.kind,
    pool: "api",
    name: provider.name,
    account: provider.name,
    plan: "",
    status: sharedStatus(share, provider),
  };
}

function accountViews(
  row: ShareRow,
  usageOf: (keyId: string, providerId: string) => ConnectUsage,
): ConnectShareAccountView[] {
  return row.accounts.flatMap(({ provider }) => {
    const shared = provider ? sharedAccount(row, provider) : null;
    return shared ? [{ ...shared, usage: usageOf(row.keyId, shared.providerId) }] : [];
  });
}

function shareView(
  row: ShareRow,
  names: Map<string, string>,
  usageOf: (keyId: string, providerId: string) => ConnectUsage,
  gatewayLogs: boolean,
  platformPii: boolean,
  piiOverrides: Map<string, boolean>,
  boostOf: (keyId: string) => number,
  now: Date,
): ConnectShareView {
  const accounts = accountViews(row, usageOf);
  const limits = keyLimits(row);
  const inspectsPii = piiOverrides.get(row.keyId) ?? platformPii;
  return {
    id: row.id,
    label: row.label,
    enabled: row.enabled,
    usageCeiling: row.usageCeiling,
    settings: { allowApi: row.allowApi, ...limits, inspectPii: inspectsPii },
    keyId: row.keyId,
    peerName: row.peerName,
    peerVersion: row.peerVersion,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    claimed: row.confirmedAt !== null,
    refusedAt: row.refusedAt?.toISOString() ?? null,
    refusedPeer: row.refusedPeer,
    logsContent: gatewayLogs && limits.logContent,
    inspectsPii,
    peerNoLogging: row.peerNoLogging,
    peerNoPii: row.peerNoPii,
    createdAt: row.createdAt.toISOString(),
    createdBy: names.get(row.createdById) ?? "",
    accounts,
    usage: totalUsage(accounts.map((account) => account.usage)),
    budgetUsage: shareBudgetUsage(row.key, boostOf(row.keyId), now),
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
  const now = new Date();
  const [names, usageOf, enterprise, piiOverrides, boostOf] = await Promise.all([
    creatorNames([row.createdById]),
    keyAccountUsage([row.keyId], usageSince()),
    getEnterprise(),
    keyPiiOverrides([row.keyId]),
    keyBoosts([row.keyId], now),
  ]);
  return shareView(
    row,
    names,
    usageOf,
    enterprise.log_content !== false,
    Boolean(enterprise.pii?.enabled),
    piiOverrides,
    boostOf,
    now,
  );
}

export async function connectShareViews(): Promise<ConnectShareView[]> {
  const rows = await shares()
    .orderBy((share) => share.createdAt.desc())
    .limit(LIST_LIMIT)
    .all();
  const keyIds = rows.map((row) => row.keyId);
  const now = new Date();
  const [names, usageOf, enterprise, piiOverrides, boostOf] = await Promise.all([
    creatorNames(rows.map((row) => row.createdById)),
    keyAccountUsage(keyIds, usageSince()),
    getEnterprise(),
    keyPiiOverrides(keyIds),
    keyBoosts(keyIds, now),
  ]);
  const gatewayLogs = enterprise.log_content !== false;
  const platformPii = Boolean(enterprise.pii?.enabled);
  return rows.map((row) => shareView(row, names, usageOf, gatewayLogs, platformPii, piiOverrides, boostOf, now));
}

function ownProviders(ids?: string[]) {
  return db.orm.public.ProviderConnection.where((provider, { fns }) =>
    ids ? fns.and(provider.id.in(ids), provider.connect.none()) : provider.connect.none(),
  )
    .select("id", "name", "kind", "enabled", "internal")
    .include("login", (login) => login.select("account", "plan", "status"))
    .orderBy((provider) => provider.createdAt.asc());
}

export async function shareableAccounts(): Promise<ShareableAccount[]> {
  const rows = await ownProviders().all();
  return rows.flatMap((provider) => sharedAccount({ enabled: true, allowApi: true }, provider) ?? []);
}

async function ownAccounts(ids: string[], allowApi: boolean): Promise<string[]> {
  const wanted = [...new Set(ids)];
  const rows = wanted.length ? await ownProviders(wanted).all() : [];
  const shared = rows.filter((provider) => sharedAccount({ enabled: true, allowApi }, provider) !== null);
  if (shared.length !== wanted.length) throw new Error("ACCOUNT_NOT_FOUND");
  return wanted;
}

function cents(amount: number): number {
  return Math.round(amount * 100) / 100;
}

async function apiAccountsOf(accountIds: string[]): Promise<string[]> {
  if (!accountIds.length) return [];
  const rows = await db.orm.public.ProviderConnection.where((provider) => provider.id.in(accountIds)).select("id", "kind").all();
  return rows.filter((row) => !isSignInKind(row.kind)).map((row) => row.id);
}

function requireApiBudget(apiAccountIds: string[], budget: number): void {
  if (apiAccountIds.length && !(budget > 0)) throw new Error("CONNECT_API_BUDGET");
}

function sharedApiAccounts(row: ShareRow): Set<string> {
  if (!row.allowApi) return new Set();
  return new Set(
    row.accounts.flatMap(({ provider }) => (provider && !isSignInKind(provider.kind) ? [provider.id] : [])),
  );
}

async function keyInspectsPii(keyId: string): Promise<boolean> {
  const [overrides, enterprise] = await Promise.all([keyPiiOverrides([keyId]), getEnterprise()]);
  return overrides.get(keyId) ?? Boolean(enterprise.pii?.enabled);
}

async function setKeyPii(q: Queryable, keyId: string, inspect: boolean): Promise<void> {
  const current = await q.orm.public.PolicyOverride.where({ keyId }).select("id", "pii", "injection", "secrets", "rules").first();
  const layer = current ? policyLayer(current) : null;
  if (inspect) {
    if (!current || !layer?.pii || layer.pii.enabled) return;
    if (!layer.injection && !layer.secrets && !layer.rules) {
      await q.orm.public.PolicyOverride.where({ id: current.id }).deleteAndCount();
      return;
    }
    await q.orm.public.PolicyOverride.where({ id: current.id }).update({ pii: null });
    return;
  }
  if (layer?.pii && !layer.pii.enabled) return;
  const base = layer?.pii ?? (await getEnterprise()).pii ?? {};
  const pii = policyLayer({ pii: { ...base, enabled: false }, ...PRIVACY_ONLY }).pii as JsonValue;
  if (current) await q.orm.public.PolicyOverride.where({ id: current.id }).update({ pii });
  else await q.orm.public.PolicyOverride.create({ keyId, pii });
}

function keyBudget(budget: number, budgetPeriod: ConnectBudgetPeriod) {
  return { maxBudget: String(cents(budget)), budgetDuration: BUDGET_DURATIONS[budgetPeriod], budgetMode: "hard" };
}

export async function createConnectShare(raw: unknown): Promise<ConnectShareCreated> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = connectShareCreateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  const accountIds = await ownAccounts(input.accountIds, input.allowApi);
  requireApiBudget(await apiAccountsOf(accountIds), cents(input.budget));
  await requireStepUp(session.user.id, input.code);
  const { token, hash } = newConnectToken();
  const id = await db.transaction(async (tx) => {
    const key = await tx.orm.public.VirtualKey.create({
      hash: digest(randomToken()),
      prefix: `lhc-${randomBytes(4).toString("hex")}`,
      keyAlias: keyAlias(input.label),
      logContent: input.logContent,
      rpmLimit: input.rpm,
      ...keyBudget(input.budget, input.budgetPeriod),
    });
    if (!input.inspectPii) await setKeyPii(tx, key.id, false);
    const share = await tx.orm.public.ConnectShare.create({
      label: input.label,
      tokenHash: hash,
      usageCeiling: input.usageCeiling,
      allowApi: input.allowApi,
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
    after: shareAudit(row, await keyInspectsPii(row.keyId)),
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
  const allowApi = input.allowApi ?? existing.allowApi;
  const accountIds = await ownAccounts(input.accountIds, allowApi);
  const before = keyLimits(existing);
  const budget = cents(input.budget ?? before.budget);
  const apiAccountIds = await apiAccountsOf(accountIds);
  requireApiBudget(apiAccountIds, budget);
  const alreadyShared = sharedApiAccounts(existing);
  if (apiAccountIds.some((id) => !alreadyShared.has(id))) await requireStepUp(session.user.id, input.code);
  const inspectedBefore = await keyInspectsPii(existing.keyId);
  const budgetPeriod = input.budgetPeriod ?? before.budgetPeriod;
  const budgetChanged = budget !== before.budget || budgetPeriod !== before.budgetPeriod;
  const periodChanged = budgetChanged && BUDGET_DURATIONS[budgetPeriod] !== (existing.key?.budgetDuration ?? "");
  await db.transaction(async (tx) => {
    const updated = await tx.orm.public.ConnectShare.where({ id: existing.id }).update({
      label: input.label,
      enabled: input.enabled,
      usageCeiling: input.usageCeiling,
      allowApi,
    });
    if (!updated) throw new Error("NOT_FOUND");
    await tx.orm.public.VirtualKey.where({ id: updated.keyId }).update({
      keyAlias: keyAlias(input.label),
      ...(input.logContent === undefined ? {} : { logContent: input.logContent }),
      ...(input.rpm === undefined ? {} : { rpmLimit: input.rpm }),
      ...(budgetChanged ? keyBudget(budget, budgetPeriod) : {}),
      ...(periodChanged ? { spendResetAt: new Date() } : {}),
    });
    if (input.inspectPii !== undefined && input.inspectPii !== inspectedBefore) {
      await setKeyPii(tx, updated.keyId, input.inspectPii);
    }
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
    before: shareAudit(existing, inspectedBefore),
    after: shareAudit(row, await keyInspectsPii(row.keyId)),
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
    before: shareAudit(existing, await keyInspectsPii(existing.keyId)),
  });
  await purgeShareActivity([existing.keyId]).catch((err: unknown) => {
    logger.warn("connect.share_purge_failed", { share: existing.id, ...errorFields(err) });
  });
  return { id: existing.id };
}
