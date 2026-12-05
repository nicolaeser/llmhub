import "server-only";
import { after } from "next/server";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { operatorCount } from "@/lib/bootstrap/operators";
import { AuthError, inputErrorCode } from "@/lib/auth/errors";
import { hashPassword } from "@/lib/auth/password";
import { templateRoleId } from "@/lib/auth/roles";
import { passwordResetEnabled, registrationEnabled } from "@/lib/auth/self-service";
import { issueEnrollmentChallenge } from "@/lib/auth/sign-in";
import { webSignIn } from "@/lib/auth/sign-in-transport";
import { consumeQuota, releaseAttempts, reserveAttempts } from "@/lib/auth/throttle";
import { digest, randomToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { ApiProblem, fieldErrors } from "@/lib/http/problem";
import { logger } from "@/lib/logging/logger";
import { renderMailHtml } from "@/lib/mail/html";
import { sendMail } from "@/lib/mail/send";
import { forgotPasswordSchema, registerSchema } from "@/schemas/auth";
import type { ProblemCode } from "@/types/errors";
import type { LoginStep, SignInTransport } from "@/types/security";

const HOUR_MS = 60 * 60 * 1000;
const TOKEN_TTL_MS = HOUR_MS;
const REGISTRATIONS_PER_CLIENT = 20;

const errorLabel = (err: unknown) =>
  err instanceof Error ? ("code" in err && typeof err.code === "string" ? err.code : err.name) : "unknown";

async function sendResetLink(email: string) {
  const user = await db.orm.public.User.where({ email }).select("id", "email", "blocked").first();
  if (!user || user.blocked) return;
  const token = randomToken();
  await db.transaction(async (tx) => {
    await tx.orm.public.PasswordResetToken.where({ userId: user.id }).deleteAndCount();
    await tx.orm.public.PasswordResetToken.create({
      userId: user.id,
      hash: digest(token),
      expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
    });
  });
  const url = new URL(`/account/reset-password?token=${token}`, env.NEXT_PUBLIC_APP_URL);
  try {
    const result = await sendMail({
      to: user.email,
      subject: "Reset your LLM Hub password",
      text: `Reset your password:\n${url}\n\nThis link expires in one hour.`,
      html: renderMailHtml({
        lang: "en",
        brand: "LLM Hub",
        title: "Reset your password",
        intro: "Use the button below to choose a new password for your LLM Hub account.",
        action: { label: "Reset password", href: url.toString() },
        paragraphs: [`If the button does not work, open this link: ${url}`],
        footer: "This link expires in one hour. If you did not ask for a reset, ignore this e-mail.",
      }),
    });
    if (!result.sent) logger.info("auth.reset_token.mail_skipped", { userId: user.id });
  } catch (err) {
    logger.info("auth.reset_token.mail_failed", {
      userId: user.id,
      error: errorLabel(err),
    });
  }
}

export async function requestPasswordReset(raw: unknown, headers: Headers): Promise<{ ok: true }> {
  if (!passwordResetEnabled()) throw new ApiProblem("RESET_DISABLED");
  const body = forgotPasswordSchema.safeParse(raw);
  if (!body.success) throw new ApiProblem("VALIDATION", undefined, { errors: fieldErrors(body.error) });
  const email = body.data.email.toLowerCase();
  const client = clientBucket(clientIp(headers));
  const allowed =
    (await consumeQuota(`reset-ip:${client}`, 10, HOUR_MS)) &&
    (await consumeQuota(`reset:${digest(email)}`, 3, HOUR_MS));
  if (!allowed) throw new ApiProblem("RATE_LIMITED");
  after(() => sendResetLink(email).catch((err) => logger.error("auth.reset_token.failed", { err: errorLabel(err) })));
  return { ok: true };
}

export async function registerAccount(
  raw: unknown,
  headers: Headers,
  transport: SignInTransport = webSignIn,
): Promise<LoginStep> {
  if (!(await registrationEnabled())) throw new ApiProblem("REGISTRATION_DISABLED");
  const client = clientBucket(clientIp(headers));
  let reservation: string[];
  try {
    reservation = await reserveAttempts([
      { key: `register:${client}`, limit: REGISTRATIONS_PER_CLIENT, windowMs: HOUR_MS },
    ]);
  } catch (error) {
    if (error instanceof AuthError) throw new ApiProblem("RATE_LIMITED");
    throw error;
  }
  const body = registerSchema.safeParse(raw);
  if (!body.success) {
    await releaseAttempts(reservation);
    throw new ApiProblem(inputErrorCode(body.error) as ProblemCode, undefined, { errors: fieldErrors(body.error) });
  }
  if ((await operatorCount()) === 0) {
    await releaseAttempts(reservation);
    throw new ApiProblem("SETUP_REQUIRED");
  }
  const { username, email, password } = body.data;
  const existing = await db.orm.public.User.where((user, { fns }) => fns.or(user.email.eq(email), user.username.eq(username)))
    .select("id")
    .first();
  if (existing) throw new ApiProblem("USER_EXISTS");
  try {
    const user = await db.orm.public.User.select("id").create({
      username,
      email,
      password: await hashPassword(password),
      passwordChangedAt: new Date(),
      roleId: await templateRoleId("viewer"),
    });
    return await issueEnrollmentChallenge(user.id, transport);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ApiProblem("USER_EXISTS");
    throw error;
  }
}
