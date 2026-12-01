import { NextRequest, NextResponse } from "next/server";
import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { operatorCount } from "@/lib/bootstrap/operators";
import { AuthError, inputErrorCode } from "@/lib/auth/errors";
import { hashPassword } from "@/lib/auth/password";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { registrationEnabled } from "@/lib/auth/self-service";
import { templateRoleId } from "@/lib/auth/roles";
import { issueEnrollmentChallenge } from "@/lib/auth/sign-in";
import { releaseAttempts, reserveAttempts } from "@/lib/auth/throttle";
import { env } from "@/lib/env";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { fieldErrors, problemResponse } from "@/lib/http/problem";
import { readJsonOr } from "@/lib/utils/json";
import { registerSchema } from "@/schemas/auth";

const HOUR_MS = 60 * 60 * 1000;
const REGISTRATIONS_PER_CLIENT = 20;

export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) return problemResponse(req, "FORBIDDEN");
  if (!(await registrationEnabled())) return problemResponse(req, "REGISTRATION_DISABLED");
  const client = clientBucket(clientIp(req.headers));
  let reservation: string[];
  try {
    reservation = await reserveAttempts([
      { key: `register:${client}`, limit: REGISTRATIONS_PER_CLIENT, windowMs: HOUR_MS },
    ]);
  } catch (error) {
    if (error instanceof AuthError) return problemResponse(req, "RATE_LIMITED");
    throw error;
  }
  const body = registerSchema.safeParse(await readJsonOr(req, null));
  if (!body.success) {
    await releaseAttempts(reservation);
    return problemResponse(req, inputErrorCode(body.error), { errors: fieldErrors(body.error) });
  }

  if ((await operatorCount()) === 0) {
    await releaseAttempts(reservation);
    return problemResponse(req, "SETUP_REQUIRED");
  }

  const { username, email, password } = body.data;
  const existing = await db.orm.public.User.where((user, { fns }) => fns.or(user.email.eq(email), user.username.eq(username)))
    .select("id")
    .first();
  if (existing) return problemResponse(req, "USER_EXISTS");

  try {
    const user = await db.orm.public.User.select("id").create({
      username,
      email,
      password: await hashPassword(password),
      passwordChangedAt: new Date(),
      roleId: await templateRoleId("viewer"),
    });
    await issueEnrollmentChallenge(user.id);
  } catch (error) {
    if (isUniqueViolation(error)) return problemResponse(req, "USER_EXISTS");
    throw error;
  }
  return NextResponse.json({ redirect: "/account/login" });
}
