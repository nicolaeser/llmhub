import "server-only";
import db from "@/lib/db/prisma";
import { AuthError } from "@/lib/auth/errors";

export async function removeUserWithInternalKeys(userId: string): Promise<{ revokedKeys: number }> {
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
