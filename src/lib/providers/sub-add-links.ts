import "server-only";
import db from "@/lib/db/prisma";
import type { ResultType } from "@/lib/db/types";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { requireStepUp } from "@/lib/auth/second-factor";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { writeAudit } from "@/lib/audit";
import { env } from "@/lib/env";
import { asStringArray } from "@/lib/gateway/core";
import { assignmentColumns, assignmentTargets, targetsMissing } from "@/lib/gateway/routing/account-assignments";
import { isSignInKind, signInKinds } from "@/lib/gateway/upstreams/provider-kinds";
import { subAddPath } from "@/lib/http/public-path";
import { auditSubAddDelete, openSubAddLinks, subAddLinkAudit } from "@/lib/providers/sub-add-prune";
import { newSubAddToken, subAddAccountViews } from "@/lib/providers/sub-add-store";
import { subAddLinkCreateSchema } from "@/schemas/sub-add";
import type { SignInKind } from "@/types/providers";
import type { SubAddCreated, SubAddLinkAccountView, SubAddLinksPayload, SubAddLinkView } from "@/types/sub-add";

const DAY_MS = 24 * 60 * 60 * 1000;
const LIST_LIMIT = 200;

function links() {
  return db.orm.public.SubAddLink.select(
    "id",
    "label",
    "kinds",
    "maxAccounts",
    "added",
    "restricted",
    "manageable",
    "expiresAt",
    "createdAt",
    "createdById",
  )
    .include("targets", (targets) =>
      targets
        .select("orgId", "teamId", "projectId", "memberId", "keyId")
        .include("org", (org) => org.select("alias"))
        .include("team", (team) => team.select("alias"))
        .include("project", (project) => project.select("alias"))
        .include("member", (member) => member.select("name", "email"))
        .include("key", (key) => key.select("keyAlias", "prefix"))
        .orderBy((target) => target.createdAt.asc()),
    )
    .include("accounts", (accounts) =>
      accounts
        .select("providerId", "createdAt", "manageHash")
        .include("provider", (provider) =>
          provider.select("kind", "enabled").include("login", (login) => login.select("account", "plan", "status")),
        )
        .orderBy((account) => account.createdAt.asc()),
    );
}

type LinkRow = ResultType<ReturnType<typeof links>>;

function findLink(id: string) {
  return links().where({ id }).first();
}

async function creatorNames(ids: string[]): Promise<Map<string, string>> {
  const known = [...new Set(ids.filter(Boolean))];
  if (!known.length) return new Map();
  const users = await db.orm.public.User.where((user) => user.id.in(known))
    .select("id", "username")
    .all();
  return new Map(users.map((user) => [user.id, user.username]));
}

function linkAccounts(rows: LinkRow["accounts"]): SubAddLinkAccountView[] {
  const managed = new Set(rows.filter((row) => row.manageHash !== null).map((row) => row.providerId));
  return subAddAccountViews(rows).map((account) => ({ ...account, manageActive: managed.has(account.providerId) }));
}

function linkView(row: LinkRow, names: Map<string, string>): SubAddLinkView {
  return {
    id: row.id,
    label: row.label,
    kinds: asStringArray(row.kinds).filter((kind): kind is SignInKind => isSignInKind(kind)),
    maxAccounts: row.maxAccounts,
    added: row.added,
    restricted: row.restricted,
    manageable: row.manageable,
    targets: assignmentTargets(row.targets),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    createdBy: names.get(row.createdById) ?? "",
    accounts: linkAccounts(row.accounts),
  };
}

async function viewOf(row: LinkRow): Promise<SubAddLinkView> {
  return linkView(row, await creatorNames([row.createdById]));
}

export async function loadSubAddLinks(): Promise<SubAddLinksPayload> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_READ);
  const rows = await links()
    .where(openSubAddLinks(new Date()))
    .orderBy((link) => link.createdAt.desc())
    .limit(LIST_LIMIT)
    .all();
  const names = await creatorNames(rows.map((row) => row.createdById));
  return {
    links: rows.map((row) => linkView(row, names)),
    kinds: signInKinds(),
    canManage: hasPerm(session.permissions, PERMISSIONS.PROVIDERS_MANAGE),
  };
}

export async function createSubAddLink(raw: unknown): Promise<SubAddCreated> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  const parsed = subAddLinkCreateSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  const kinds = [...new Set(input.kinds)];
  if (!kinds.every(isSignInKind)) throw new Error("UNKNOWN_PROVIDER_KIND");
  const targets = input.restricted ? input.targets : [];
  if (await targetsMissing(targets)) throw new Error("NOT_FOUND");
  await requireStepUp(session.user.id, input.code);
  const { token, hash } = newSubAddToken();
  const columns = assignmentColumns(targets);
  const created = await db.orm.public.SubAddLink.create({
    label: input.label,
    tokenHash: hash,
    kinds,
    maxAccounts: input.maxAccounts,
    restricted: input.restricted,
    manageable: input.manageable,
    expiresAt: new Date(Date.now() + input.days * DAY_MS),
    createdById: session.user.id,
    ...(columns.length ? { targets: (relation) => relation.create(columns) } : {}),
  });
  const row = await findLink(created.id);
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "provider_sub_add.create",
    objectType: "provider_sub_add",
    objectId: row.id,
    after: subAddLinkAudit(row),
  });
  return {
    link: await viewOf(row),
    url: `${env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "")}${subAddPath(token)}`,
  };
}

export async function deleteSubAddLink(id: string): Promise<{ id: string }> {
  const session = await requirePlatformPermission(PERMISSIONS.PROVIDERS_MANAGE);
  if (!id) throw new Error("MISSING_ID");
  const row = await findLink(id);
  if (!row) throw new Error("NOT_FOUND");
  const deleted = await db.orm.public.SubAddLink.where({ id }).deleteAndCount();
  if (!deleted) throw new Error("NOT_FOUND");

  await auditSubAddDelete(session.user.id, row, "revoked");
  return { id };
}
