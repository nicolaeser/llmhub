import "server-only";
import db from "@/lib/db/prisma";
import { longestPause, rowPause } from "@/lib/keys/pause";
import type { KeyBindingRow, KeyTenancy } from "@/types/keys";
import type { HeldPause } from "@/types/structure";

const EMPTY: KeyTenancy = { userId: "", memberId: "", projectId: "", teamId: "", orgId: "" };


export function ownerCompany(owner: { isOwner: boolean; orgId: string | null }, row: Pick<KeyBindingRow, "orgId">): string {
  return owner.isOwner ? (row.orgId ?? "") : (owner.orgId ?? "");
}

export function isInternalKey(row: Pick<KeyBindingRow, "memberId" | "projectId">): boolean {
  return !row.memberId && !row.projectId;
}

export async function resolveKeyTenancy(
  row: KeyBindingRow,
  now = new Date(),
): Promise<{ tenancy: KeyTenancy; active: boolean; pause: HeldPause | null }> {
  if (row.memberId) {
    const member = await db.orm.public.Member.select("orgId", "teamId", "blocked", "paused", "pausedUntil")
      .where({ id: row.memberId })
      .first();
    return {
      tenancy: { ...EMPTY, memberId: row.memberId, teamId: member?.teamId ?? "", orgId: member?.orgId ?? "" },
      active: Boolean(member && !member.blocked),
      pause: rowPause("member", member, now),
    };
  }
  if (row.projectId) {
    const project = await db.orm.public.Project.select("orgId", "teamId", "paused", "pausedUntil")
      .where({ id: row.projectId })
      .first();
    return {
      tenancy: { ...EMPTY, projectId: row.projectId, teamId: project?.teamId ?? "", orgId: project?.orgId ?? "" },
      active: Boolean(project),
      pause: rowPause("project", project, now),
    };
  }
  const owner = row.userId
    ? await db.orm.public.User.select("id", "blocked", "credentialsSuspendedAt", "orgId", "isOwner").where({ id: row.userId }).first()
    : null;
  return {
    tenancy: { ...EMPTY, userId: owner?.id ?? "", orgId: owner ? ownerCompany(owner, row) : "" },
    active: Boolean(owner && !owner.blocked && !owner.credentialsSuspendedAt),
    pause: null,
  };
}

export async function placePause(
  tenancy: Pick<KeyTenancy, "teamId" | "orgId">,
  now = new Date(),
): Promise<HeldPause | null> {
  const [team, org] = await Promise.all([
    tenancy.teamId ? db.orm.public.Team.select("paused", "pausedUntil").where({ id: tenancy.teamId }).first() : null,
    tenancy.orgId ? db.orm.public.Organization.select("paused", "pausedUntil").where({ id: tenancy.orgId }).first() : null,
  ]);
  return longestPause([rowPause("team", team, now), rowPause("org", org, now)]);
}
