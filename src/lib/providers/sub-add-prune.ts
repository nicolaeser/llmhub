import "server-only";
import type { ModelAccessor, ModelCallbackTools } from "@prisma/orm-postgres/orm-client";
import type { Contract } from "@/generated/prisma/contract";
import db, { type Queryable } from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { asStringArray } from "@/lib/gateway/core";
import { assignmentTargets } from "@/lib/gateway/routing/account-assignments";
import { subAddStatus } from "@/lib/providers/sub-add-status";
import type { AssignmentSource } from "@/types/providers";
import type { SubAddDeleteReason, SubAddLinkState } from "@/types/sub-add";

const PRUNE_BATCH = 50;

type LinkFields = ModelAccessor<Contract, "SubAddLink", "public">;
type LinkTools = ModelCallbackTools<Contract, "SubAddLink", "public">;

export function auditedSubAddLinks(q: Queryable = db) {
  return q.orm.public.SubAddLink.select("id", "label", "kinds", "maxAccounts", "added", "restricted", "manageable", "expiresAt").include(
    "targets",
    (targets) => targets.select("orgId", "teamId", "projectId", "memberId", "keyId"),
  );
}

type AuditedLink = SubAddLinkState & {
  id: string;
  label: string;
  kinds: unknown;
  restricted: boolean;
  manageable: boolean;
  expiresAt: Date;
  targets: AssignmentSource[];
};

export function subAddLinkAudit(row: AuditedLink, now = Date.now()) {
  return {
    label: row.label,
    kinds: asStringArray(row.kinds),
    maxAccounts: row.maxAccounts,
    added: row.added,
    restricted: row.restricted,
    manageable: row.manageable,
    targets: assignmentTargets(row.targets).map((target) => ({ scope: target.scope, id: target.id })),
    expiresAt: row.expiresAt.toISOString(),
    status: subAddStatus(row, now),
  };
}

export async function auditSubAddDelete(actor: string, row: AuditedLink, reason: SubAddDeleteReason): Promise<void> {
  await writeAudit({
    actor,
    action: "provider_sub_add.delete",
    objectType: "provider_sub_add",
    objectId: row.id,
    before: subAddLinkAudit(row),
    after: { reason },
  });
}

export function finishedSubAddLinks(now: Date) {
  return (link: LinkFields, { fns }: LinkTools) =>
    fns.or(link.expiresAt.lte(now), fns.and(link.maxAccounts.isNotNull(), link.maxAccounts.lte(link.added)));
}

export function openSubAddLinks(now: Date) {
  return (link: LinkFields, { fns }: LinkTools) =>
    fns.and(link.expiresAt.gt(now), fns.or(link.maxAccounts.isNull(), link.maxAccounts.gt(link.added)));
}

export async function pruneSubAddLinks(actor: string, now = Date.now()): Promise<string[]> {
  const rows = await auditedSubAddLinks()
    .where(finishedSubAddLinks(new Date(now)))
    .orderBy((link) => link.createdAt.asc())
    .limit(PRUNE_BATCH)
    .all();
  const removed: string[] = [];
  for (const row of rows) {
    const deleted = await db.orm.public.SubAddLink.where({ id: row.id }).deleteAndCount();
    if (!deleted) continue;

    removed.push(row.id);
    await auditSubAddDelete(actor, row, subAddStatus(row, now) === "used_up" ? "used_up" : "expired");
  }
  return removed;
}
