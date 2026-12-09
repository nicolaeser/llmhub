import "server-only";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { securityEvent, userActor } from "@/lib/auth/security-events";
import type { AuthenticatedSession } from "@/types/auth";

export async function suspendCredentials(userId: string, actor: string, ipAddress: string | null): Promise<boolean> {
  const count = await atomic.increment(
    db,
    "User",
    { id: userId, isOwner: false, credentialsSuspendedAt: null },
    { revision: 1 },
    { credentialsSuspendedAt: new Date() },
  );
  if (!count) return false;
  await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(actor, "credentials.suspended", ipAddress) });
  await writeAudit({ actor, action: "user.credentials_suspended", objectType: "user", objectId: userId });
  return true;
}

export async function restoreCredentials(userId: string, actorId: string, ipAddress: string | null): Promise<boolean> {
  const restored = await db.transaction(async (tx) => {
    const suspended = await tx.orm.public.User.where({ id: userId })
      .where((user) => user.credentialsSuspendedAt.isNotNull())
      .select("id")
      .forUpdate()
      .first();
    if (!suspended) return false;
    return (await atomic.increment(tx, "User", { id: userId }, { revision: 1 }, { credentialsSuspendedAt: null })) > 0;
  });
  if (!restored) return false;
  await db.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(userActor(actorId), "credentials.restored", ipAddress) });
  await writeAudit({ actor: actorId, action: "user.credentials_restored", objectType: "user", objectId: userId });
  return true;
}

export async function canRestoreOwnCredentials(session: AuthenticatedSession): Promise<boolean> {
  const suspendedAt = session.user.credentialsSuspendedAt;
  if (!suspendedAt || session.secondFactor !== "SSO" || !session.role) return false;
  const current = await db.orm.public.Session.where({ id: session.sessionId }).select("createdAt").first();
  return Boolean(current && current.createdAt > suspendedAt);
}

export async function restoreOwnCredentials(session: AuthenticatedSession): Promise<void> {
  if (!(await canRestoreOwnCredentials(session))) throw new AuthError("FORBIDDEN");
  await restoreCredentials(session.user.id, session.user.id, session.ipAddress);
}
