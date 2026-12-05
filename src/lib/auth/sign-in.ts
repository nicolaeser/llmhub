import "server-only";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { atomic } from "@/lib/db/sql";
import { AuthError, parseAuthInput } from "@/lib/auth/errors";
import { digest, randomToken } from "@/lib/crypto";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "@/lib/auth/password";
import { requestMeta, startSession } from "@/lib/auth/session";
import { webSignIn } from "@/lib/auth/sign-in-transport";
import {
  advanceToPasswordStep,
  challengeExpired,
  clearLoginChallenge,
  consumeLoginChallenge,
  currentLoginChallenge,
  issueLoginChallenge,
  reserveChallengeAttempt,
} from "@/lib/auth/login-challenge";
import {
  consumePasswordlessCeremony,
  passkeyAuthenticationOptions,
  passkeyChallengeExpired,
  passkeyFailed,
  passkeysAvailable,
  startPasswordlessCeremony,
  verifyPasskeyAssertion,
} from "@/lib/auth/passkeys";
import { newRecoveryCodes } from "@/lib/auth/recovery-codes";
import {
  guardSecondFactor,
  remainingRecoveryCodes,
  verifySecondFactor,
} from "@/lib/auth/second-factor";
import {
  LOGIN_ATTEMPT_WINDOW_MS,
  assertRequestRate,
  clearFailedAttempts,
  releaseAttempts,
  reserveAttempts,
  secondFactorThrottle,
} from "@/lib/auth/throttle";
import {
  matchTotp,
  newTotpSecret,
  openTotpSecret,
  sealTotpSecret,
  totpEnrollment,
} from "@/lib/auth/totp";
import { localSignInAccess, recordEmergencySignIn } from "@/lib/auth/local-sign-in";
import { securityEvent, userActor } from "@/lib/auth/security-events";
import { clientBucket } from "@/lib/http/client-ip";
import {
  passkeyAssertionSchema,
  passwordSignInSchema,
  requiredPasswordChangeSchema,
  secondFactorProofSchema,
  totpCodeSchema,
} from "@/schemas/auth";
import type {
  EnrollmentConfirmation,
  IssuedSession,
  LoginChallengeRecord,
  LoginMethod,
  LoginResult,
  LoginStep,
  SecondFactorMethod,
  SignInTransport,
  TotpEnrollment,
} from "@/types/security";

const ENROLLMENT_WINDOW_MS = 15 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const CLIENT_SIGN_INS_PER_MINUTE = 30;
const CLIENT_FAILURES = 10;
const ACCOUNT_FAILURES = 50;
const ENROLLMENT_STARTS = 10;
const CLIENT_PASSKEY_LOGINS_PER_MINUTE = 20;
const PASSKEY_LOGINS_PER_MINUTE = 120;
const secondFactorMethods: readonly SecondFactorMethod[] = ["TOTP", "RECOVERY", "PASSKEY"];

let dummyHash: Promise<string> | null = null;

async function verifyMethods(userId: string): Promise<LoginMethod[]> {
  if (!passkeysAvailable()) return ["totp", "recovery"];
  const { passkeys } = await db.orm.public.UserPasskey.where({ userId }).aggregate((aggregate) => ({ passkeys: aggregate.count() }));
  return passkeys ? ["totp", "recovery", "passkey"] : ["totp", "recovery"];
}

async function assertPasswordlessRate() {
  const { ipAddress } = await requestMeta();
  await assertRequestRate(
    `passkey-login:${clientBucket(ipAddress)}`,
    CLIENT_PASSKEY_LOGINS_PER_MINUTE,
    MINUTE_MS,
  );
  await assertRequestRate("passkey-login", PASSKEY_LOGINS_PER_MINUTE, MINUTE_MS);
}

async function checkCredentials(email: string, password: string) {
  const user = await db.orm.public.User.where({ email }).first();
  dummyHash ??= hashPassword(randomToken());
  const valid = await verifyPassword(user?.password ?? (await dummyHash), password);
  return user && !user.blocked && valid ? user : null;
}

export async function issueEnrollmentChallenge(
  userId: string,
  transport: SignInTransport = webSignIn,
): Promise<LoginStep> {
  const { expiresAt } = await issueLoginChallenge(userId, "ENROLL", undefined, transport);
  return { step: "enroll", expiresAt: expiresAt.toISOString() };
}

export async function passwordSignIn(raw: unknown, transport: SignInTransport = webSignIn): Promise<LoginResult> {
  const input = parseAuthInput(passwordSignInSchema, raw);
  const meta = await requestMeta();
  const client = clientBucket(meta.ipAddress);
  await assertRequestRate(`login:${client}`, CLIENT_SIGN_INS_PER_MINUTE, MINUTE_MS);
  const account = `login:${digest(input.email)}`;
  const throttleKey = `${account}:${client}`;
  const reservation = await reserveAttempts([
    { key: throttleKey, limit: CLIENT_FAILURES, windowMs: LOGIN_ATTEMPT_WINDOW_MS },
    { key: account, limit: ACCOUNT_FAILURES, windowMs: LOGIN_ATTEMPT_WINDOW_MS },
  ]);
  const user = await checkCredentials(input.email, input.password).catch(async (error: unknown) => {
    await releaseAttempts(reservation);
    throw error;
  });
  if (!user) throw new AuthError("INVALID_CREDENTIALS");
  await clearFailedAttempts(throttleKey);
  await releaseAttempts(reservation);
  await localSignInAccess(user);
  if ((await secondFactorThrottle(user.id)).blocked) throw new AuthError("SECOND_FACTOR_LOCKED");
  const totp = await db.orm.public.UserTotp.where({ userId: user.id }).select("enabledAt").first();
  if (!totp?.enabledAt) {
    const { expiresAt } = await issueLoginChallenge(user.id, "ENROLL", undefined, transport);
    return { step: "enroll", expiresAt: expiresAt.toISOString() };
  }
  const { expiresAt } = await issueLoginChallenge(user.id, "VERIFY", undefined, transport);
  return {
    step: "verify",
    methods: await verifyMethods(user.id),
    expiresAt: expiresAt.toISOString(),
  };
}

export async function loginState(): Promise<LoginStep> {
  try {
    const challenge = await currentLoginChallenge();
    const expiresAt = challenge.expiresAt.toISOString();
    if (challenge.purpose === "ENROLL") return { step: "enroll", expiresAt };
    if (challenge.purpose === "PASSWORD") return { step: "password", expiresAt };
    return { step: "verify", methods: await verifyMethods(challenge.userId), expiresAt };
  } catch {
    return { step: null };
  }
}

export async function cancelSignIn(transport: SignInTransport = webSignIn): Promise<LoginStep> {
  await clearLoginChallenge(transport);
  return { step: null };
}

async function completeSignIn(
  challenge: LoginChallengeRecord,
  method: SecondFactorMethod,
  transport: SignInTransport,
): Promise<LoginResult> {
  if (challenge.user.mustChangePassword) {
    const { expiresAt } = await advanceToPasswordStep(
      challenge.id,
      challenge.purpose as "VERIFY" | "ENROLL",
      method,
      transport,
    );
    return { step: "password", expiresAt: expiresAt.toISOString() };
  }
  const emergency = await localSignInAccess(challenge.user);
  await consumeLoginChallenge(challenge.id);
  await transport.startSession(challenge.userId, method);
  await clearLoginChallenge(transport);
  if (emergency) await recordEmergencySignIn(challenge.user, method, (await requestMeta()).ipAddress);
  return {
    step: "done",
    method,
    recoveryCodesRemaining:
      method === "RECOVERY" ? await remainingRecoveryCodes(challenge.userId) : null,
  };
}

export async function startEnrollment(transport: SignInTransport = webSignIn): Promise<TotpEnrollment> {
  const challenge = await currentLoginChallenge("ENROLL", transport);
  const userId = challenge.userId;
  await assertRequestRate(`totp-enroll:${userId}`, ENROLLMENT_STARTS, ENROLLMENT_WINDOW_MS);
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
  return {
    ...(await totpEnrollment(challenge.user.email, secret)),
    expiresAt: challenge.expiresAt.toISOString(),
  };
}

export async function confirmEnrollment(
  raw: unknown,
  transport: SignInTransport = webSignIn,
): Promise<EnrollmentConfirmation> {
  const { code } = parseAuthInput(totpCodeSchema, raw);
  const challenge = await currentLoginChallenge("ENROLL", transport);
  const userId = challenge.userId;
  await reserveChallengeAttempt(challenge.id);
  const row = await db.orm.public.UserTotp.where({ userId }).select("pendingSecret", "pendingAt", "enabledAt").first();
  if (
    !row?.pendingSecret ||
    !row.pendingAt ||
    row.enabledAt ||
    Date.now() - row.pendingAt.getTime() > ENROLLMENT_WINDOW_MS
  ) {
    throw new AuthError("TWO_FACTOR_CHANGED");
  }
  const pendingSecret = row.pendingSecret;
  const step = await guardSecondFactor(userId, () =>
    matchTotp(openTotpSecret(userId, pendingSecret), code, null),
  );
  const mustChange = challenge.user.mustChangePassword;
  const emergency = mustChange ? false : await localSignInAccess(challenge.user);
  const meta = await requestMeta();
  let next: LoginResult;
  let session: IssuedSession | null = null;
  if (mustChange) {
    const { expiresAt } = await advanceToPasswordStep(challenge.id, "ENROLL", "TOTP", transport);
    next = { step: "password", expiresAt: expiresAt.toISOString() };
  } else {
    await consumeLoginChallenge(challenge.id);
    session = await transport.prepareSession(userId);
    next = { step: "done", method: "TOTP", recoveryCodesRemaining: null };
  }
  const { codes, hashes } = newRecoveryCodes();
  const enrolled = await db.transaction(async (tx) => {
    const updated = await tx.orm.public.UserTotp.where({ userId, pendingSecret, enabledAt: null }).updateAndCount({
      secret: pendingSecret,
      enabledAt: new Date(),
      lastTimeStep: step,
      pendingSecret: null,
      pendingAt: null,
    });
    if (!updated) return false;
    await tx.orm.public.RecoveryCode.where({ userId }).deleteAndCount();
    await tx.orm.public.RecoveryCode.createAndCount(hashes.map((codeHash) => ({ userId, codeHash })));
    if (session) {
      await tx.orm.public.Session.create({
        userId,
        tokenHash: session.tokenHash,
        expiresAt: session.expiresAt,
        secondFactor: "TOTP",
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        ...session.fields,
      });
    }
    await tx.orm.public.UserSecurityEvent.create({ userId, ...securityEvent(userActor(userId), "2fa.enrolled", meta.ipAddress) });
    return true;
  });
  if (!enrolled) throw new AuthError("TWO_FACTOR_CHANGED");
  if (session) {
    await transport.deliverSession(session, "TOTP");
    await clearLoginChallenge(transport);
  }
  if (emergency) await recordEmergencySignIn(challenge.user, "TOTP", meta.ipAddress);
  return { recoveryCodes: codes, next };
}

export async function verifyLoginSecondFactor(
  raw: unknown,
  transport: SignInTransport = webSignIn,
): Promise<LoginResult> {
  const proof = parseAuthInput(secondFactorProofSchema, raw);
  const challenge = await currentLoginChallenge("VERIFY", transport);
  await reserveChallengeAttempt(challenge.id);
  const method = await verifySecondFactor(challenge.userId, proof);
  return completeSignIn(challenge, method, transport);
}

export async function passkeySecondFactorOptions(transport: SignInTransport = webSignIn) {
  const challenge = await currentLoginChallenge("VERIFY", transport);
  const passkeys = await db.orm.public.UserPasskey.where({ userId: challenge.userId }).select("credentialId", "transports").all();
  if (!passkeys.length) throw passkeyFailed();
  const options = await passkeyAuthenticationOptions(passkeys);
  const count = await db.orm.public.LoginChallenge.where({ id: challenge.id, consumedAt: null, purpose: "VERIFY" }).updateAndCount({
    webauthnChallenge: options.challenge,
  });
  if (count !== 1) throw challengeExpired();
  return options;
}

export async function verifyPasskeySecondFactor(
  raw: unknown,
  transport: SignInTransport = webSignIn,
): Promise<LoginResult> {
  const { response } = parseAuthInput(passkeyAssertionSchema, raw);
  const challenge = await currentLoginChallenge("VERIFY", transport);
  await reserveChallengeAttempt(challenge.id);
  const expected = challenge.webauthnChallenge;
  if (!expected) throw passkeyChallengeExpired();
  const count = await db.orm.public.LoginChallenge.where({ id: challenge.id, webauthnChallenge: expected }).updateAndCount({
    webauthnChallenge: null,
  });
  if (count !== 1) throw passkeyChallengeExpired();
  await verifyPasskeyAssertion(response, expected, false, challenge.userId);
  return completeSignIn(challenge, "PASSKEY", transport);
}

export async function passwordlessOptions() {
  await assertPasswordlessRate();
  const options = await passkeyAuthenticationOptions(null);
  await startPasswordlessCeremony(options.challenge);
  return options;
}

export async function verifyPasswordless(raw: unknown): Promise<LoginResult> {
  const { response } = parseAuthInput(passkeyAssertionSchema, raw);
  await assertPasswordlessRate();
  const expected = await consumePasswordlessCeremony();
  if (!expected) throw passkeyChallengeExpired();
  const { userId } = await verifyPasskeyAssertion(response, expected, true);
  const user = await db.orm.public.User.where({ id: userId })
    .select("id", "username", "email", "blocked", "isOwner", "emergencyAccess", "externalId", "mustChangePassword")
    .include("totp", (totp) => totp.select("enabledAt"))
    .first();
  if (!user || user.blocked || !user.totp?.enabledAt) throw passkeyFailed();
  const emergency = await localSignInAccess(user);
  if (user.mustChangePassword) {
    const { expiresAt } = await issueLoginChallenge(userId, "PASSWORD", "PASSKEY");
    return { step: "password", expiresAt: expiresAt.toISOString() };
  }
  await startSession(userId, "PASSKEY");
  await clearLoginChallenge();
  if (emergency) await recordEmergencySignIn(user, "PASSKEY", (await requestMeta()).ipAddress);
  return { step: "done", method: "PASSKEY", recoveryCodesRemaining: null };
}

export async function completePasswordChange(
  raw: unknown,
  transport: SignInTransport = webSignIn,
): Promise<LoginResult> {
  const { password } = parseAuthInput(requiredPasswordChangeSchema, raw);
  const challenge = await currentLoginChallenge("PASSWORD", transport);
  assertPasswordPolicy(password, [challenge.user.email, challenge.user.username]);
  await reserveChallengeAttempt(challenge.id);
  const factor = secondFactorMethods.find((method) => method === challenge.factor);
  if (!factor) throw challengeExpired();
  const user = await db.orm.public.User.where({ id: challenge.userId })
    .select("password")
    .include("totp", (totp) => totp.select("enabledAt"))
    .first();
  if (!user) throw challengeExpired();
  if (!user.totp?.enabledAt) throw new AuthError("TWO_FACTOR_ENROLLMENT_REQUIRED");
  if (await verifyPassword(user.password, password)) throw new AuthError("PASSWORD_REUSED");
  const passwordHash = await hashPassword(password);
  const emergency = await localSignInAccess(challenge.user);
  await consumeLoginChallenge(challenge.id);
  const session = await transport.prepareSession(challenge.userId);
  const meta = await requestMeta();
  const changed = await db.transaction(async (tx) => {
    const updated = await atomic.increment(
      tx,
      "User",
      { id: challenge.userId, password: user.password },
      { revision: 1 },
      { password: passwordHash, mustChangePassword: false, passwordChangedAt: new Date() },
    );
    if (!updated) return false;
    await tx.orm.public.Session.create({
      userId: challenge.userId,
      tokenHash: session.tokenHash,
      expiresAt: session.expiresAt,
      secondFactor: factor,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      ...session.fields,
    });
    await tx.orm.public.UserSecurityEvent.create({
      userId: challenge.userId,
      ...securityEvent(userActor(challenge.userId), "password.changed", meta.ipAddress),
    });
    return true;
  });
  if (!changed) throw challengeExpired();
  await transport.deliverSession(session, factor);
  await clearLoginChallenge(transport);
  if (emergency) await recordEmergencySignIn(challenge.user, factor, meta.ipAddress);
  return { step: "done", method: factor, recoveryCodesRemaining: null };
}
