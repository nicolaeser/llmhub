import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { AuthError } from "@/lib/auth/errors";
import { assertRequestRate } from "@/lib/auth/throttle";
import { newTotpSecret, sealTotpSecret } from "@/lib/auth/totp";

export const TOTP_ENROLLMENT_WINDOW_MS = 15 * 60 * 1000;
const ENROLLMENT_STARTS = 10;

export async function stageTotpEnrollment(userId: string): Promise<string> {
  await assertRequestRate(`totp-enroll:${userId}`, ENROLLMENT_STARTS, TOTP_ENROLLMENT_WINDOW_MS);
  const secret = newTotpSecret();
  const pendingSecret = sealTotpSecret(userId, secret);
  const pendingAt = new Date();
  const existing = await db.orm.public.UserTotp.where({ userId }).select("enabledAt").first();
  if (existing?.enabledAt) throw new AuthError("TWO_FACTOR_ALREADY_ENABLED");
  let stored = false;
  if (!existing) {
    try {
      await db.orm.public.UserTotp.create({ userId, pendingSecret, pendingAt });
      stored = true;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  if (!stored) {
    const count = await db.orm.public.UserTotp.where({ userId, enabledAt: null }).updateAndCount({ pendingSecret, pendingAt });
    if (count !== 1) throw new AuthError("TWO_FACTOR_ALREADY_ENABLED");
  }
  return secret;
}

export async function pendingEnrollmentSecret(userId: string): Promise<string> {
  const row = await db.orm.public.UserTotp.where({ userId }).select("pendingSecret", "pendingAt", "enabledAt").first();
  if (
    !row?.pendingSecret ||
    !row.pendingAt ||
    row.enabledAt ||
    Date.now() - row.pendingAt.getTime() > TOTP_ENROLLMENT_WINDOW_MS
  ) {
    throw new AuthError("TWO_FACTOR_CHANGED");
  }
  return row.pendingSecret;
}

export async function enablePendingTotp(
  tx: Queryable,
  userId: string,
  pendingSecret: string,
  step: number,
  recoveryCodeHashes: string[],
): Promise<boolean> {
  const updated = await tx.orm.public.UserTotp.where({ userId, pendingSecret, enabledAt: null }).updateAndCount({
    secret: pendingSecret,
    enabledAt: new Date(),
    lastTimeStep: step,
    pendingSecret: null,
    pendingAt: null,
  });
  if (!updated) return false;
  await tx.orm.public.RecoveryCode.where({ userId }).deleteAndCount();
  await tx.orm.public.RecoveryCode.createAndCount(recoveryCodeHashes.map((codeHash) => ({ userId, codeHash })));
  return true;
}

export async function discardPendingEnrollment(userId: string) {
  await db.orm.public.UserTotp.where({ userId, enabledAt: null }).updateAndCount({ pendingSecret: null, pendingAt: null });
}
