import { SESSION_ABSOLUTE_TTL_MS, SESSION_IDLE_TTL_MS } from "@/lib/auth/cookie";
import type { RowFilter } from "@/lib/gateway/request-logs/request-log-where";
import type { AppPlatform, SessionKind } from "@/types/auth";

const DAY_MS = 24 * 60 * 60 * 1000;

export const APP_SESSION_IDLE_TTL_MS = 30 * DAY_MS;
export const APP_SESSION_ABSOLUTE_TTL_MS = 90 * DAY_MS;
export const MAX_SESSIONS_PER_KIND = 10;
export const APP_TOKEN_PREFIX = "lhapp_";

const APP_TOKEN = /^lhapp_[0-9a-f]{64}$/;

export function isAppSessionToken(token: string): boolean {
  return token.startsWith(APP_TOKEN_PREFIX);
}

export function wellFormedAppToken(token: string): boolean {
  return APP_TOKEN.test(token);
}

export function sessionIdleTtl(kind: SessionKind): number {
  return kind === "app" ? APP_SESSION_IDLE_TTL_MS : SESSION_IDLE_TTL_MS;
}

export function sessionAbsoluteTtl(kind: SessionKind): number {
  return kind === "app" ? APP_SESSION_ABSOLUTE_TTL_MS : SESSION_ABSOLUTE_TTL_MS;
}

export function liveSession(now: Date): RowFilter<"Session"> {
  const at = now.getTime();
  return (session, { fns }) =>
    fns.and(
      session.expiresAt.gt(now),
      fns.or(
        fns.and(session.kind.eq("web"), session.lastActive.gt(new Date(at - SESSION_IDLE_TTL_MS))),
        fns.and(session.kind.eq("app"), session.lastActive.gt(new Date(at - APP_SESSION_IDLE_TTL_MS))),
      ),
    );
}

export function idleSession(now: Date): RowFilter<"Session"> {
  const at = now.getTime();
  return (session, { fns }) =>
    fns.or(
      fns.and(session.kind.neq("app"), session.lastActive.lt(new Date(at - SESSION_IDLE_TTL_MS))),
      fns.and(session.kind.eq("app"), session.lastActive.lt(new Date(at - APP_SESSION_IDLE_TTL_MS))),
    );
}

export const APP_PLATFORMS: readonly AppPlatform[] = ["ios", "android", "web"];
