import { NextRequest, NextResponse } from "next/server";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import { digest } from "@/lib/crypto";
import { env } from "@/lib/env";
import { fieldErrors, problemResponse } from "@/lib/http/problem";
import { inputErrorCode } from "@/lib/auth/errors";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { passwordPolicyIssue } from "@/lib/auth/password-policy";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { SYSTEM_ACTOR, securityEvent } from "@/lib/auth/security-events";
import { readJsonOr } from "@/lib/utils/json";
import { resetPasswordSchema } from "@/schemas/auth";

export async function POST(req: NextRequest) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) return problemResponse(req, "FORBIDDEN");
  const body = resetPasswordSchema.safeParse(await readJsonOr(req, null));
  if (!body.success) {
    return problemResponse(req, inputErrorCode(body.error), { errors: fieldErrors(body.error) });
  }
  const row = await db.orm.public.PasswordResetToken.where({ hash: digest(body.data.token) })
    .include("user", (user) => user.select("email", "username", "password"))
    .first();
  const user = row?.user;
  if (!row || !user || row.usedAt || row.expiresAt < new Date()) return problemResponse(req, "INVALID_TOKEN");
  const issue = passwordPolicyIssue(body.data.password, [user.email, user.username]);
  if (issue) return problemResponse(req, issue);
  if (await verifyPassword(user.password, body.data.password)) {
    return problemResponse(req, "PASSWORD_REUSED");
  }
  const count = await db.orm.public.PasswordResetToken.where({ id: row.id, usedAt: null }).updateAndCount({ usedAt: new Date() });
  if (count !== 1) return problemResponse(req, "INVALID_TOKEN");
  const password = await hashPassword(body.data.password);
  const changed = await db.transaction(async (tx) => {
    const updated = await atomic.increment(
      tx,
      "User",
      { id: row.userId },
      { revision: 1 },
      { password, passwordChangedAt: new Date(), mustChangePassword: false },
    );
    if (!updated) return false;
    await tx.orm.public.Session.where({ userId: row.userId }).deleteAndCount();
    await tx.orm.public.LoginChallenge.where({ userId: row.userId }).deleteAndCount();
    await tx.orm.public.PasswordResetToken.where({ userId: row.userId }).deleteAndCount();
    await tx.orm.public.UserSecurityEvent.create({ userId: row.userId, ...securityEvent(SYSTEM_ACTOR, "password.reset") });
    return true;
  });
  if (!changed) return problemResponse(req, "INVALID_TOKEN");
  return NextResponse.json({ ok: true });
}
