import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";

export async function grantHolderActive(
  grant: { userId: string; keyId: string },
  q: Queryable = db,
  now = new Date(),
): Promise<boolean> {
  const user = await q.orm.public.User.where({ id: grant.userId })
    .select("id", "blocked", "credentialsSuspendedAt", "orgId")
    .include("org", (org) => org.select("oauthApps"))
    .first();
  const key = await q.orm.public.VirtualKey.where({ id: grant.keyId })
    .select("id", "userId", "orgId", "blocked", "expiresAt")
    .include("org", (org) => org.select("oauthApps"))
    .first();
  if (!user || user.blocked || user.credentialsSuspendedAt) return false;
  if (!key || key.userId !== user.id || key.blocked || (key.expiresAt && key.expiresAt <= now)) return false;
  if (user.orgId && key.orgId !== user.orgId) return false;
  if (user.org && !user.org.oauthApps) return false;
  if (key.org && !key.org.oauthApps) return false;
  return true;
}
