import "server-only";

import db from "@/lib/db/prisma";
import { digest, randomToken } from "@/lib/crypto";
import { createKeySchema, pauseKeySchema, updateKeySchema } from "@/schemas/keys";
import type { ZodType } from "zod";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, inCompany, keyVisibleTo, setupLinks, spendScope } from "@/lib/auth/scope";
import { managesMcpRules } from "@/lib/mcp/scope";
import { serverIdsChange } from "@/lib/mcp/key-access";
import { API_KEY_PREFIX, keyKindOf, MCP_TOKEN_PREFIX } from "@/lib/keys/kind";
import { keyHolds, keyReferences, listKeysWithLastUse, toKeyView } from "@/lib/keys/view";
import { pauseEnd, pauseSnapshot } from "@/lib/keys/pause";
import { readsTemplates } from "@/lib/models/templates";
import { alertKeyBlocked } from "@/lib/alerts/notify";
import { writeAudit } from "@/lib/audit";
import { usageTotals, usageWindowStart } from "@/lib/usage/usage-totals";
import { loadBudget } from "@/lib/tenancy/budgets";
import { money } from "@/lib/utils/money";
import { textList } from "@/lib/utils/lists";
import { isInternalKey } from "@/lib/gateway/access/key-tenancy";
import { loadModelPolicies, TEMPLATE_RULE_FIELDS } from "@/lib/gateway/access/model-access";
import { templateModels, templateRulesOf } from "@/lib/gateway/access/model-policy";
import { isSignInKind, signInKinds } from "@/lib/gateway/upstreams/provider-kinds";
import type { AuthenticatedSession } from "@/types/auth";
import type { KeyAccountOption, KeyActivity, KeyChoices, KeyDetail, KeyDetailPage, KeyPatch } from "@/types/keys";
import type { SpendScope } from "@/types/structure";

async function keyBinding(
  session: AuthenticatedSession,
  projectId: string,
  memberId: string,
  current: { projectId: string | null; memberId: string | null } | null = null,
) {
  if (projectId && memberId) throw new Error("KEY_BINDING_CONFLICT");
  const unchanged = current !== null && (current.projectId ?? "") === projectId && (current.memberId ?? "") === memberId;
  const bindsTenancy = Boolean(projectId || memberId || current?.projectId || current?.memberId);
  if (bindsTenancy && !unchanged && !hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE)) {
    throw new Error("FORBIDDEN");
  }
  if (projectId) {
    const project = await db.orm.public.Project.select("id", "orgId", "teamId").where({ id: projectId }).first();
    if (!project?.orgId || !inCompany(session, project.orgId)) throw new Error("PROJECT_NOT_FOUND");
    return { projectId: project.id, memberId: null, teamId: project.teamId, orgId: project.orgId };
  }
  if (memberId) {
    const member = await db.orm.public.Member.select("id", "orgId", "teamId").where({ id: memberId }).first();
    if (!member || !inCompany(session, member.orgId)) throw new Error("MEMBER_NOT_FOUND");
    return { projectId: null, memberId: member.id, teamId: member.teamId, orgId: member.orgId };
  }
  return null;
}

async function metersConnectShare(keyId: string): Promise<boolean> {
  return (await db.orm.public.ConnectShare.select("id").where({ keyId }).first()) !== null;
}

async function refuseConnectShareKey(keyId: string): Promise<void> {
  if (await metersConnectShare(keyId)) throw new Error("CONNECT_SHARE_KEY");
}

function refuseNonApiKey(row: { kind: string }): void {
  if (keyKindOf(row.kind) !== "api") throw new Error("NOT_FOUND");
}

function secretPrefixOf(kind: string): string {
  const resolved = keyKindOf(kind);
  if (resolved === "oauth") throw new Error("NOT_FOUND");
  return resolved === "mcp" ? MCP_TOKEN_PREFIX : API_KEY_PREFIX;
}

function parseKeyInput<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

function keysWithTemplates() {
  return db.orm.public.VirtualKey.include("templates", (templates) => templates.select("templateId"));
}

async function keyTemplates(ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const found = await db.orm.public.ModelTemplate.where((template) => template.id.in(unique)).aggregate((aggregate) => ({
    templates: aggregate.count(),
  }));
  if (found.templates !== unique.length) throw new Error("TEMPLATE_NOT_FOUND");
  return unique;
}

function readsKeyAccounts(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.PROVIDERS_READ) && !companyOf(session);
}

function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

async function keyAccounts(session: AuthenticatedSession, ids: string[], current: string[] = []): Promise<string[]> {
  if (sameIds(ids, current)) return current;
  if (!readsKeyAccounts(session)) throw new Error("FORBIDDEN");
  const added = ids.filter((id) => !current.includes(id));
  if (!added.length) return ids;
  const found = await db.orm.public.ProviderConnection.select("kind")
    .where((provider) => provider.id.in(added))
    .all();
  if (found.length !== added.length || !found.every((row) => isSignInKind(row.kind))) {
    throw new Error("ACCOUNT_NOT_FOUND");
  }
  return ids;
}

async function accountChoices(session: AuthenticatedSession): Promise<KeyAccountOption[]> {
  if (!readsKeyAccounts(session)) return [];
  const kinds = signInKinds();
  if (!kinds.length) return [];
  const rows = await db.orm.public.ProviderConnection.select("id", "name", "kind")
    .include("login", (login) => login.select("account"))
    .include("connect", (connect) => connect.select("account"))
    .where((provider) => provider.kind.in(kinds))
    .orderBy([(provider) => provider.kind.asc(), (provider) => provider.name.asc()])
    .all();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    account: row.login?.account ?? row.connect?.account ?? "",
  }));
}

export async function createKey(raw: unknown) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  const input = parseKeyInput(createKeySchema, raw);
  const tenancy = (await keyBinding(session, input.projectId, input.memberId)) ?? {
    projectId: null,
    memberId: null,
    teamId: null,
    orgId: companyOf(session),
  };
  const templates = await keyTemplates(input.templateIds);
  const accountIds = await keyAccounts(session, input.accountIds);
  const mcpServerIds = (await serverIdsChange(session, input.mcpServerIds, [])) ?? [];
  const secret = `${API_KEY_PREFIX}${randomToken()}`;
  const row = await keysWithTemplates().create({
    hash: digest(secret),
    prefix: secret.slice(0, 12),
    keyAlias: input.alias,
    userId: session.user.id,
    ...tenancy,
    models: input.models,
    ...(templates.length ? { templates: (links) => links.create(templates.map((templateId) => ({ templateId }))) } : {}),
    rpmLimit: input.rpm,
    tpmLimit: input.tpm,
    maxRequestCost: String(input.maxRequestCost),
    allowedIps: input.allowedIps,
    allowedEndpoints: input.allowedEndpoints,
    accessWindows: input.accessWindows,
    accessTimeZone: input.accessTimeZone,
    logContent: input.logContent,
    accountIds,
    mcpServerIds,
    expiresAt: input.days ? new Date(Date.now() + input.days * 86400000) : null,
  });
  await writeAudit({
    actor: session.user.id,
    action: "key.create",
    objectType: "key",
    objectId: row.id,
    after: {
      alias: row.keyAlias,
      ...tenancy,
      models: input.models,
      templateIds: templates,
      allowedIps: input.allowedIps,
      allowedEndpoints: input.allowedEndpoints,
      accessWindows: input.accessWindows,
      accessTimeZone: input.accessTimeZone,
      logContent: input.logContent,
      accountIds,
      mcpServerIds,
    },
  });
  return { key: { ...toKeyView(row), key: secret } };
}

export async function updateKey(raw: unknown) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  const input = parseKeyInput(updateKeySchema, raw);
  const existing = await db.orm.public.VirtualKey.where({ id: input.id }).first();
  if (!existing || !keyVisibleTo(session, existing)) throw new Error("NOT_FOUND");
  refuseNonApiKey(existing);
  if ((input.projectId || input.memberId) && (await metersConnectShare(existing.id))) throw new Error("CONNECT_SHARE_KEY");
  const bound = await keyBinding(session, input.projectId, input.memberId, existing);
  const tenancy =
    bound ??
    (isInternalKey(existing)
      ? { projectId: null, memberId: null, teamId: null, orgId: existing.orgId }
      : { projectId: null, memberId: null, teamId: null, orgId: companyOf(session), userId: session.user.id });
  const templates = await keyTemplates(input.templateIds);
  const accountIds = await keyAccounts(session, input.accountIds, textList(existing.accountIds));
  const mcpServerIds = await serverIdsChange(session, input.mcpServerIds, textList(existing.mcpServerIds));
  const after = {
    keyAlias: input.alias,
    ...tenancy,
    models: input.models,
    rpmLimit: input.rpm,
    tpmLimit: input.tpm,
    maxRequestCost: input.maxRequestCost,
    allowedIps: input.allowedIps,
    allowedEndpoints: input.allowedEndpoints,
    accessWindows: input.accessWindows,
    accessTimeZone: input.accessTimeZone,
    logContent: input.logContent,
    accountIds,
    ...(mcpServerIds ? { mcpServerIds } : {}),
    blocked: input.blocked,
  };
  const row = await db.transaction(async (tx) => {
    const updated = await tx.orm.public.VirtualKey.where({ id: input.id }).update({
      ...after,
      maxRequestCost: String(after.maxRequestCost),
    });
    if (!updated) return null;
    await tx.orm.public.VirtualKeyTemplate.where({ keyId: input.id }).deleteAndCount();
    if (templates.length) {
      await tx.orm.public.VirtualKeyTemplate.createAndCount(templates.map((templateId) => ({ keyId: input.id, templateId })));
    }
    return tx.orm.public.VirtualKey.include("templates", (links) => links.select("templateId"))
      .where({ id: input.id })
      .firstOrThrow();
  });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "key.update",
    objectType: "key",
    objectId: existing.id,
    after: { ...after, templateIds: templates },
  });
  if (row.blocked && !existing.blocked) {
    void alertKeyBlocked(row, session.user.username || session.user.email);
  }
  return { key: toKeyView(row) };
}

export async function patchKey(id: string, patch: KeyPatch) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const row = await keysWithTemplates().where({ id }).first();
  if (!row || !keyVisibleTo(session, row)) throw new Error("NOT_FOUND");
  const current = toKeyView(row);
  const rebinds = patch.projectId !== undefined || patch.memberId !== undefined;
  return updateKey({
    id: current.token_id,
    alias: patch.alias ?? (current.key_alias || current.key_name),
    projectId: rebinds ? (patch.projectId ?? "") : current.project_id,
    memberId: rebinds ? (patch.memberId ?? "") : current.member_id,
    models: patch.models ?? current.models,
    templateIds: patch.templateIds ?? current.templates,
    rpm: patch.rpm ?? current.rpm_limit,
    tpm: patch.tpm ?? current.tpm_limit,
    maxRequestCost: patch.maxRequestCost ?? current.max_request_cost,
    allowedIps: patch.allowedIps ?? current.allowed_ips,
    allowedEndpoints: patch.allowedEndpoints ?? current.allowed_endpoints,
    accessWindows: patch.accessWindows ?? current.access_windows,
    accessTimeZone: patch.accessTimeZone ?? current.access_time_zone,
    logContent: patch.logContent ?? current.log_content,
    accountIds: patch.accountIds ?? current.account_ids,
    mcpServerIds: patch.mcpServerIds,
    blocked: patch.blocked ?? current.blocked,
  });
}

export async function pauseKey(raw: unknown) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  const input = parseKeyInput(pauseKeySchema, raw);
  const existing = await db.orm.public.VirtualKey.where({ id: input.id }).first();
  if (!existing || !keyVisibleTo(session, existing)) throw new Error("NOT_FOUND");
  const pausedUntil = pauseEnd(input.hours, new Date());
  const row = await keysWithTemplates().where({ id: existing.id }).update({ paused: true, pausedUntil });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "key.pause",
    objectType: "key",
    objectId: existing.id,
    before: pauseSnapshot(existing),
    after: pauseSnapshot(row),
  });
  return { key: toKeyView(row) };
}

export async function resumeKey(id: string) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await db.orm.public.VirtualKey.where({ id }).first();
  if (!existing || !keyVisibleTo(session, existing)) throw new Error("NOT_FOUND");
  const row = await keysWithTemplates().where({ id: existing.id }).update({ paused: false, pausedUntil: null });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "key.resume",
    objectType: "key",
    objectId: existing.id,
    before: pauseSnapshot(existing),
    after: pauseSnapshot(row),
  });
  return { key: toKeyView(row) };
}

export async function rotateKey(id: string) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await db.orm.public.VirtualKey.where({ id }).first();
  if (!existing || !keyVisibleTo(session, existing) || keyKindOf(existing.kind) === "oauth") {
    throw new Error("NOT_FOUND");
  }
  await refuseConnectShareKey(existing.id);
  return rotateKeySecret(existing, session.user.id);
}

export async function rotateKeySecret(existing: { id: string; kind: string; hash: string }, actor: string) {
  const secret = `${secretPrefixOf(existing.kind)}${randomToken()}`;
  const row = await keysWithTemplates()
    .where({ id: existing.id })
    .update({
      prevHash: existing.hash,
      prevHashUntil: new Date(Date.now() + 60 * 60 * 1000),
      hash: digest(secret),
      prefix: secret.slice(0, 12),
    });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor,
    action: "key.rotate",
    objectType: "key",
    objectId: row.id,
    after: { kind: row.kind, prefix: row.prefix },
  });
  return { key: { ...toKeyView(row), key: secret } };
}

export async function revokeKey(id: string) {
  const session = await requirePermission(PERMISSIONS.KEYS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const existing = await db.orm.public.VirtualKey.where({ id }).first();
  if (!existing || !keyVisibleTo(session, existing)) {
    throw new Error("NOT_FOUND");
  }
  await refuseConnectShareKey(existing.id);
  if (!(await db.orm.public.VirtualKey.where({ id }).delete())) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "key.revoke",
    objectType: "key",
    objectId: existing.id,
    after: { kind: existing.kind, alias: existing.keyAlias, prefix: existing.prefix },
  });
  return { id: existing.id };
}

export async function keyOptions(session: AuthenticatedSession): Promise<KeyChoices> {
  const [policies, templates, accounts] = await Promise.all([
    loadModelPolicies(),
    db.orm.public.ModelTemplate.select(...TEMPLATE_RULE_FIELDS, "name", "description")
      .orderBy((template) => template.name.asc())
      .all(),
    accountChoices(session),
  ]);
  return {
    models: policies.map((policy) => policy.alias),
    templates: templates.map((template) => ({
      id: template.id,
      name: template.name,
      description: template.description,
      matches: templateModels(templateRulesOf(template), policies),
    })),
    canTemplates: readsTemplates(session),
    accounts,
    canAccounts: readsKeyAccounts(session),
  };
}

export async function loadKeyOptions(): Promise<KeyChoices> {
  return keyOptions(await requirePermission(PERMISSIONS.KEYS_MANAGE));
}

export async function loadKeyDetail(id: string): Promise<KeyDetail> {
  const session = await requirePermission(PERMISSIONS.KEYS_READ);
  if (typeof id !== "string" || !id.trim()) throw new Error("MISSING_ID");
  const row = await db.orm.public.VirtualKey.include("templates", (templates) =>
    templates.select("templateId").include("template", (template) => template.select("name")),
  )
    .where({ id: id.trim() })
    .first();
  if (!row || !keyVisibleTo(session, row)) throw new Error("NOT_FOUND");
  refuseNonApiKey(row);
  return {
    key: toKeyView(row),
    templates: row.templates
      .map((entry) => ({ id: entry.templateId, name: entry.template?.name ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

async function keyPlaces(session: AuthenticatedSession, refs: Omit<ReturnType<typeof keyReferences>, "users">) {
  const company = companyOf(session) || undefined;
  const seesTenancy = hasPerm(session.permissions, PERMISSIONS.TENANCY_READ) || hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE);
  const visible = (ids: string[]) => seesTenancy || ids.length > 0;
  const [orgs, teams, projects, members] = await Promise.all([
    company || visible(refs.orgs)
      ? db.orm.public.Organization.select("id", "alias")
          .where((row, { fns }) => (company ? row.id.eq(company) : seesTenancy ? fns.and() : row.id.in(refs.orgs)))
          .orderBy((row) => row.alias.asc())
          .all()
      : [],
    visible(refs.teams)
      ? db.orm.public.Team.select("id", "alias", "orgId")
          .where({ orgId: company })
          .where((row, { fns }) => (seesTenancy ? fns.and() : row.id.in(refs.teams)))
          .orderBy((row) => row.alias.asc())
          .all()
      : [],
    visible(refs.projects)
      ? db.orm.public.Project.select("id", "alias", "orgId", "teamId")
          .where({ orgId: company })
          .where((row, { fns }) => (seesTenancy ? fns.and() : row.id.in(refs.projects)))
          .orderBy((row) => row.alias.asc())
          .all()
      : [],
    visible(refs.members)
      ? db.orm.public.Member.select("id", "name", "orgId", "teamId")
          .where({ orgId: company })
          .where((row, { fns }) => (seesTenancy ? fns.and() : row.id.in(refs.members)))
          .orderBy((row) => row.name.asc())
          .all()
      : [],
  ]);
  return {
    orgs,
    teams: teams.map((row) => ({ id: row.id, alias: row.alias, orgId: row.orgId ?? "" })),
    projects: projects.map((row) => ({
      id: row.id,
      alias: row.alias,
      orgId: row.orgId ?? "",
      teamId: row.teamId ?? "",
    })),
    members: members.map((row) => ({
      id: row.id,
      alias: row.name,
      orgId: row.orgId,
      teamId: row.teamId ?? "",
    })),
  };
}

export async function loadKeysPage() {
  const session = await requirePermission(PERMISSIONS.KEYS_READ);
  const company = companyOf(session);
  const { keys, lastUsed } = await listKeysWithLastUse(session);
  const refs = keyReferences(keys, session.user.id);
  const [places, users, choices, providerCount, overview, held] = await Promise.all([
    keyPlaces(session, refs),
    db.orm.public.User.select("id", "username")
      .where({ orgId: company || undefined })
      .where((user) => user.id.in(refs.users))
      .all(),
    keyOptions(session),
    db.orm.public.ProviderConnection.aggregate((aggregate) => ({ providers: aggregate.count() })).then((counted) => counted.providers),
    hasPerm(session.permissions, PERMISSIONS.SPEND_READ) ? usageTotals(7, spendScope(session)) : null,
    keyHolds(keys),
  ]);
  return {
    keys,
    lastUsed,
    held,
    companyId: company ?? "",
    ...places,
    owners: Object.fromEntries(users.map((user) => [user.id, user.username])),
    ...choices,
    providers: providerCount,
    overview,
    selfId: session.user.id,
    canManage: hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE),
    canBind: hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE),
    canBudget: hasPerm(session.permissions, PERMISSIONS.BUDGETS_MANAGE),
    canMcp: managesMcpRules(session, company ?? null),
    canOpenCompanies: hasPerm(session.permissions, PERMISSIONS.TENANCY_READ),
    setupLinks: setupLinks(session),
  };
}

async function keyActivity(keyId: string, scope: SpendScope): Promise<KeyActivity> {
  const [totals, key] = await Promise.all([
    db.orm.public.UsageDaily.where({ keyId, orgId: scope.orgId, userId: scope.userId })
      .where((row) => row.day.gte(usageWindowStart(7)))
      .aggregate((aggregate) => ({
        cost: aggregate.sum("cost"),
        requests: aggregate.sum("requests"),
        errors: aggregate.sum("errors"),
      })),
    db.orm.public.VirtualKey.select("lastUsedAt").where({ id: keyId }).first(),
  ]);
  return {
    spend7d: money(totals.cost),
    requests7d: totals.requests ?? 0,
    errors7d: totals.errors ?? 0,
    lastUsed: key?.lastUsedAt?.toISOString() ?? "",
  };
}

export async function loadKeyDetailPage(id: string): Promise<KeyDetailPage> {
  const session = await requirePermission(PERMISSIONS.KEYS_READ);
  const detail = await loadKeyDetail(id);
  const key = detail.key;
  const company = companyOf(session);
  const canSeeUsage = hasPerm(session.permissions, PERMISSIONS.SPEND_READ);
  const canBudget = hasPerm(session.permissions, PERMISSIONS.BUDGETS_MANAGE);
  const refs = keyReferences([key], session.user.id);
  const [places, user, choices, activity, budget, held] = await Promise.all([
    keyPlaces(session, refs),
    key.user_id
      ? db.orm.public.User.select("username")
          .where({ id: key.user_id, orgId: company || undefined })
          .first()
      : null,
    keyOptions(session),
    canSeeUsage ? keyActivity(key.token_id, spendScope(session)) : null,
    canBudget ? loadBudget({ kind: "key", id: key.token_id }) : null,
    keyHolds([key]),
  ]);
  const kind = key.member_id ? "member" : key.project_id ? "project" : "internal";
  const target =
    kind === "project"
      ? places.projects.find((row) => row.id === key.project_id)
      : kind === "member"
        ? places.members.find((row) => row.id === key.member_id)
        : undefined;
  return {
    ...detail,
    held: held[key.token_id] ?? null,
    owner: {
      kind,
      name: target?.alias ?? (kind === "internal" ? (user?.username ?? "") : ""),
      orgId: key.org_id,
      orgAlias: places.orgs.find((row) => row.id === key.org_id)?.alias ?? "",
      teamAlias: places.teams.find((row) => row.id === key.team_id)?.alias ?? "",
    },
    activity,
    budget,
    options: { ...choices, companyId: company ?? "", ...places },
    selfName: session.user.username,
    canManage: hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE),
    canBind: hasPerm(session.permissions, PERMISSIONS.TENANCY_MANAGE),
    canBudget,
    canMcp: managesMcpRules(session, company ?? null),
    canSeeUsage,
    canOpenCompany: hasPerm(session.permissions, PERMISSIONS.TENANCY_READ) && Boolean(key.org_id),
  };
}
