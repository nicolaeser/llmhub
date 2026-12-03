import "server-only";
import db from "@/lib/db/prisma";
import { SESSION_IDLE_TTL_MS } from "@/lib/auth/cookie";
import type { AuthCleanupResult } from "@/types/security";

const HOUR_MS = 60 * 60 * 1000;
const PENDING_ENROLLMENT_TTL_MS = 24 * HOUR_MS;

export async function purgeAuthRecords(now = new Date()): Promise<AuthCleanupResult> {
  const at = now.getTime();
  const [sessions, challenges, ceremonies, enrollments] = await Promise.all([
    db.orm.public.Session.where((session, { fns }) =>
      fns.or(session.expiresAt.lt(now), session.lastActive.lt(new Date(at - SESSION_IDLE_TTL_MS))),
    ).deleteAndCount(),
    db.orm.public.LoginChallenge.where((challenge, { fns }) =>
      fns.or(challenge.expiresAt.lt(now), challenge.consumedAt.lt(new Date(at - HOUR_MS))),
    ).deleteAndCount(),
    db.orm.public.AuthCeremony.where((ceremony) => ceremony.expiresAt.lt(now)).deleteAndCount(),
    db.orm.public.UserTotp.where((totp) => totp.pendingAt.lt(new Date(at - PENDING_ENROLLMENT_TTL_MS))).updateAndCount({
      pendingSecret: null,
      pendingAt: null,
    }),
  ]);
  await db.orm.public.UserTotp.where({ enabledAt: null, pendingSecret: null }).deleteAndCount();
  return { sessions, challenges, ceremonies, enrollments };
}
