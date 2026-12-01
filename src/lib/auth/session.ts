import "server-only";
import { cookies, headers } from "next/headers";
import db from "@/lib/db/prisma";
import { effectivePermissions } from "@/lib/auth/permissions";
import { digest, randomToken } from "@/lib/crypto";
import { clientIp } from "@/lib/http/client-ip";
import {
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_COOKIE,
  SESSION_IDLE_TTL_MS,
  SSO_UNVERIFIED_LIMIT_MS,
  sessionCookieOptions,
  signSessionToken,
  verifySessionCookie,
} from "@/lib/auth/cookie";
import { localSessionRefused } from "@/lib/auth/local-sign-in";
import { readWorkspaceOrgId } from "@/lib/auth/workspace-cookie";
import type { RequestMeta, SessionResult } from "@/types/auth";
import type { SessionFactor } from "@/types/security";

const MAX_SESSIONS = 10;
const ACTIVITY_WRITE_INTERVAL_MS = 60_000;

export function newSessionToken(now = new Date()) {
  const token = randomToken();
  return {
    token,
    tokenHash: digest(token),
    expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_TTL_MS),
  };
}

export async function requestMeta(): Promise<RequestMeta> {
  const h = await headers();
  return { ipAddress: clientIp(h), userAgent: h.get("user-agent")?.slice(0, 512) ?? null };
}

export async function pruneSessions(userId: string): Promise<void> {
  const rows = await db.orm.public.Session.where({ userId })
    .orderBy((session) => session.createdAt.desc())
    .select("id")
    .offset(MAX_SESSIONS - 1)
    .all();
  if (rows.length) {
    const ids = rows.map((row) => row.id);
    await db.orm.public.Session.where((session) => session.id.in(ids)).deleteAndCount();
  }
}

export async function createSession(
  userId: string,
  secondFactor: SessionFactor,
  meta: RequestMeta,
): Promise<{ id: string; cookie: string; expiresAt: Date }> {
  await pruneSessions(userId);
  const session = newSessionToken();
  const row = await db.orm.public.Session.create({
    userId,
    tokenHash: session.tokenHash,
    expiresAt: session.expiresAt,
    secondFactor,
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
  });
  return { id: row.id, cookie: await signSessionToken(session.token), expiresAt: session.expiresAt };
}

export async function currentSessionToken(): Promise<string | null> {
  const raw = (await cookies()).get(SESSION_COOKIE)?.value;
  return raw ? verifySessionCookie(raw) : null;
}

export async function sessionUserId(value: string | null | undefined): Promise<string | null> {
  const token = value ? await verifySessionCookie(value) : null;
  if (!token) return null;
  const row = await db.orm.public.Session.where({ tokenHash: digest(token) }).select("userId").first();
  return row?.userId ?? null;
}

export async function revokeSessionByToken(token: string) {
  await db.orm.public.Session.where({ tokenHash: digest(token) }).deleteAndCount();
}

export async function revokeSessionCookie(value: string | null | undefined) {
  const token = value ? await verifySessionCookie(value) : null;
  if (token) await revokeSessionByToken(token);
}

export async function setSessionCookie(token: string, expiresAt: Date) {
  const store = await cookies();
  await revokeSessionCookie(store.get(SESSION_COOKIE)?.value);
  const opts = sessionCookieOptions(expiresAt);
  store.set(opts.name, await signSessionToken(token), opts);
}

export async function startSession(
  userId: string,
  secondFactor: SessionFactor,
): Promise<void> {
  const store = await cookies();
  await revokeSessionCookie(store.get(SESSION_COOKIE)?.value);
  const { cookie, expiresAt } = await createSession(userId, secondFactor, await requestMeta());
  const opts = sessionCookieOptions(expiresAt);
  store.set(opts.name, cookie, opts);
}

export const SESSION_FACTORS: readonly SessionFactor[] = ["TOTP", "RECOVERY", "PASSKEY", "SSO"];
export const SSO_RECHECK = "SSO_RECHECK";

function ssoRecheckDue(sso: { refreshToken: string | null; validatedAt: Date } | null, createdAt: Date, now: number) {
  if (sso?.refreshToken) return false;
  return now - (sso?.validatedAt ?? createdAt).getTime() >= SSO_UNVERIFIED_LIMIT_MS;
}

export async function getSession(): Promise<SessionResult> {
  const token = await currentSessionToken();
  if (!token) return { error: true, message: "Unauthorized" };
  const row = await db.orm.public.Session.where({ tokenHash: digest(token) })
    .include("sso", (sso) => sso.select("refreshToken", "validatedAt"))
    .include("user", (owner) =>
      owner
        .include("role", (role) => role.select("id", "templateKey", "name", "permissions"))
        .include("identities", (identity) => identity.select("issuer")),
    )
    .first();
  const now = Date.now();
  const factor = SESSION_FACTORS.find((value) => value === row?.secondFactor);
  if (
    !row ||
    !row.user ||
    !factor ||
    row.expiresAt.getTime() <= now ||
    now - row.lastActive.getTime() > SESSION_IDLE_TTL_MS ||
    row.user.blocked
  ) {
    return { error: true, message: "Unauthorized" };
  }
  const { role, identities, ...user } = row.user;
  if (factor === "SSO" && ssoRecheckDue(row.sso, row.createdAt, now)) return { error: true, message: SSO_RECHECK };
  if (factor !== "SSO" && (await localSessionRefused({ ...user, identities }))) {
    return { error: true, message: "Unauthorized" };
  }

  if (now - row.lastActive.getTime() > ACTIVITY_WRITE_INTERVAL_MS) {
    const touched = await db.orm.public.Session.where({ id: row.id }).select("id").update({ lastActive: new Date(now) });
    if (!touched) return { error: true, message: "Unauthorized" };
  }

  return {
    error: false,
    sessionId: row.id,
    user: { ...user, roleId: user.roleId },
    isOwner: user.isOwner,
    workspaceOrgId: await readWorkspaceOrgId(user.isOwner),
    role: role ? { id: role.id, templateKey: role.templateKey, name: role.name } : null,
    permissions: effectivePermissions({
      isOwner: user.isOwner,
      rolePermissions: role?.permissions ?? [],
      orgId: user.orgId,
    }),
    secondFactor: factor,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
  };
}

