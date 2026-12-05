import "server-only";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { AuthError } from "@/lib/auth/errors";
import { CHALLENGE_COOKIE, ceremonyCookieOptions } from "@/lib/auth/cookie";
import { digest, randomToken } from "@/lib/crypto";
import type { ChallengePurpose, ChallengeTransport, LoginChallengeRecord, SecondFactorMethod } from "@/types/security";

const CHALLENGE_TTL_MS: Record<ChallengePurpose, number> = {
  VERIFY: 5 * 60 * 1000,
  ENROLL: 15 * 60 * 1000,
  PASSWORD: 10 * 60 * 1000,
};

const MAX_CHALLENGE_ATTEMPTS = 5;

export const challengeExpired = () => new AuthError("LOGIN_CHALLENGE_EXPIRED");

async function setChallengeCookie(token: string, expiresAt: Date) {
  const opts = ceremonyCookieOptions(CHALLENGE_COOKIE, expiresAt);
  (await cookies()).set(opts.name, token, opts);
}

export const cookieChallenges: ChallengeTransport = {
  kind: "web",
  readChallenge: async () => (await cookies()).get(CHALLENGE_COOKIE)?.value ?? null,
  writeChallenge: setChallengeCookie,
  clearChallenge: async () => {
    (await cookies()).set({ ...ceremonyCookieOptions(CHALLENGE_COOKIE, new Date(0)), value: "" });
  },
};

export async function issueLoginChallenge(
  userId: string,
  purpose: ChallengePurpose,
  factor?: SecondFactorMethod,
  transport: ChallengeTransport = cookieChallenges,
) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS[purpose]);
  await db.orm.public.LoginChallenge.where({ userId, consumedAt: null }).deleteAndCount();
  await db.orm.public.LoginChallenge.create({
    userId,
    tokenHash: digest(token),
    purpose,
    transport: transport.kind,
    factor: factor ?? null,
    expiresAt,
  });
  await transport.writeChallenge(token, expiresAt);
  return { expiresAt };
}

export async function currentLoginChallenge(
  purpose?: ChallengePurpose,
  transport: ChallengeTransport = cookieChallenges,
): Promise<LoginChallengeRecord> {
  const token = await transport.readChallenge();
  if (!token) throw challengeExpired();
  const challenge = await db.orm.public.LoginChallenge.where({ tokenHash: digest(token), transport: transport.kind })
    .include("user", (user) =>
      user.select("id", "email", "username", "blocked", "mustChangePassword", "isOwner", "emergencyAccess", "externalId"),
    )
    .first();
  const user = challenge?.user;
  if (
    !challenge ||
    !user ||
    challenge.consumedAt ||
    challenge.expiresAt <= new Date() ||
    challenge.attempts >= MAX_CHALLENGE_ATTEMPTS ||
    user.blocked ||
    (purpose && challenge.purpose !== purpose)
  ) {
    throw challengeExpired();
  }
  return { ...challenge, user };
}

export async function reserveChallengeAttempt(id: string) {
  const reserved = await db.transaction(async (tx) => {
    const open = await tx.orm.public.LoginChallenge.where({ id, consumedAt: null })
      .where((challenge, { fns }) => fns.and(challenge.expiresAt.gt(new Date()), challenge.attempts.lt(MAX_CHALLENGE_ATTEMPTS)))
      .select("id")
      .forUpdate()
      .first();
    return open ? atomic.increment(tx, "LoginChallenge", { id }, { attempts: 1 }) : 0;
  });
  if (reserved !== 1) throw challengeExpired();
}

export async function consumeLoginChallenge(id: string) {
  const count = await db.orm.public.LoginChallenge.where({ id, consumedAt: null })
    .where((challenge) => challenge.expiresAt.gt(new Date()))
    .updateAndCount({ consumedAt: new Date() });
  if (count !== 1) throw challengeExpired();
}

export async function advanceToPasswordStep(
  id: string,
  from: ChallengePurpose,
  factor: SecondFactorMethod,
  transport: ChallengeTransport = cookieChallenges,
) {
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS.PASSWORD);
  const count = await db.orm.public.LoginChallenge.where({ id, purpose: from, consumedAt: null })
    .where((challenge) => challenge.expiresAt.gt(new Date()))
    .updateAndCount({
      purpose: "PASSWORD",
      factor,
      attempts: 0,
      webauthnChallenge: null,
      expiresAt,
    });
  if (count !== 1) throw challengeExpired();
  const token = await transport.readChallenge();
  if (token) await transport.writeChallenge(token, expiresAt);
  return { expiresAt };
}

export async function clearLoginChallenge(transport: ChallengeTransport = cookieChallenges) {
  const token = await transport.readChallenge();
  if (token) {
    await db.orm.public.LoginChallenge.where({ tokenHash: digest(token), transport: transport.kind }).deleteAndCount();
  }
  await transport.clearChallenge();
}
