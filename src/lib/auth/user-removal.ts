import "server-only";
import db from "@/lib/db/prisma";
import { AuthError } from "@/lib/auth/errors";
import { revokeUserMcpLogins } from "@/lib/mcp/oauth-revoke";

export async function removeUserWithInternalKeys(userId: string): Promise<{ revokedKeys: number }> {
  const target = await db.orm.public.User.where({ id: userId, isOwner: false }).select("id").first();
  if (!target) throw new AuthError("USER_NOT_FOUND");
  await revokeUserMcpLogins(userId);
  return db.transaction(async (tx) => {
    const keys = await tx.orm.public.VirtualKey.where({ userId, projectId: null, memberId: null }).select("id").all();
    const ids = keys.map((key) => key.id);
    await tx.orm.public.TempBudget.where((budget, { fns }) => {
      const own = fns.and(budget.entityType.eq("user"), budget.entityId.eq(userId));
      return ids.length ? fns.or(fns.and(budget.entityType.eq("key"), budget.entityId.in(ids)), own) : own;
    }).deleteAndCount();
    const revokedKeys = ids.length ? await tx.orm.public.VirtualKey.where((key) => key.id.in(ids)).deleteAndCount() : 0;
    const removed = await tx.orm.public.User.where({ id: userId, isOwner: false }).delete();
    if (!removed) throw new AuthError("USER_NOT_FOUND");
    return { revokedKeys };
  });
}
