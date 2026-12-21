import "server-only";
import db from "@/lib/db/prisma";
import { SESSION_IDLE_TTL_MS } from "@/lib/auth/cookie";
import { ssoRecheckDueAt } from "@/lib/auth/session";
import { APP_SESSION_IDLE_TTL_MS } from "@/lib/auth/session-kind";
import { mobileAppSettings, roleAllowed } from "@/lib/settings/mobile-app";
import { accessKey, effectivePermissions, hasPerm, PERMISSIONS, switchesWorkspace } from "@/lib/auth/permissions";
import { spendScopeFor } from "@/lib/auth/scope";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { holdLiveStream, subscribeLive } from "@/lib/updates/live";
import { LIVE_FEEDS } from "@/lib/updates/live-feeds";
import { subscribeTopic } from "@/lib/updates/live-topics";
import { updaterSnapshot } from "@/lib/updates/updater-store";
import { livePayload } from "@/lib/updates/updater-view";
import type { Permission } from "@/types/auth";
import type { LiveFeed, LiveTopic, LiveViewer } from "@/types/live";
import type { SpendScope } from "@/types/structure";
import type { UpdaterSnapshot } from "@/types/updates";

export const LIVE_HEARTBEAT_MS = 15_000;
export const LIVE_RETRY_MS = 3_000;
export const LIVE_ACCESS_RECHECK_MS = 15_000;

export const LIVE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
};

export type LiveAccess = { canRead: boolean; canManage: boolean; viewer: LiveViewer; key: string };

export function liveAccess(permissions: readonly Permission[], scope: SpendScope = {}, key = ""): LiveAccess {
  return {
    canRead: hasPerm(permissions, PERMISSIONS.SETTINGS_READ),
    canManage: hasPerm(permissions, PERMISSIONS.SETTINGS_MANAGE),
    viewer: { permissions: [...permissions], scope },
    key,
  };
}

export function sseEvent(event: string, data: string): string {
  return `event: ${event}\ndata: ${data}\n\n`;
}

type LiveUser = {
  id: string;
  blocked: boolean;
  isOwner: boolean;
  orgId: string | null;
  roleId: string | null;
  role: { permissions: unknown } | null;
};

function accessOfUser(user: LiveUser, workspaceOrgId: string | null): LiveAccess {
  const permissions = effectivePermissions({
    isOwner: user.isOwner,
    rolePermissions: user.role?.permissions ?? [],
    orgId: user.orgId,
  });
  const scope = spendScopeFor({
    company: switchesWorkspace({ isOwner: user.isOwner, orgId: user.orgId, permissions }) ? workspaceOrgId : user.orgId,
    seesAll: hasPerm(permissions, PERMISSIONS.SPEND_READ_ALL),
    userId: user.id,
  });
  return liveAccess(permissions, scope, accessKey({ isOwner: user.isOwner, orgId: user.orgId, permissions }));
}

function liveSessions() {
  return db.orm.public.Session.include("user", (user) =>
    user.select("id", "blocked", "isOwner", "orgId", "roleId").include("role", (role) => role.select("permissions")),
  );
}

export function liveSessionAccess(workspaceOrgId: string | null) {
  return async (sessionId: string, now: number): Promise<LiveAccess | null> => {
    const row = await liveSessions().where({ id: sessionId }).first();
    const user = row?.user;
    if (!row || !user || user.blocked || row.expiresAt.getTime() <= now) return null;
    if (now - row.lastActive.getTime() > SESSION_IDLE_TTL_MS) return null;
    return accessOfUser(user, workspaceOrgId);
  };
}

export function appLiveSessionAccess(workspaceOrgId: string | null) {
  return async (sessionId: string, now: number): Promise<LiveAccess | null> => {
    const [row, policy] = await Promise.all([
      liveSessions()
        .where({ id: sessionId })
        .include("sso", (sso) => sso.select("refreshToken", "validatedAt"))
        .first(),
      mobileAppSettings(),
    ]);
    const user = row?.user;
    if (!row || !user || row.kind !== "app" || user.blocked || row.expiresAt.getTime() <= now) return null;
    if (now - row.lastActive.getTime() > APP_SESSION_IDLE_TTL_MS) return null;
    const due = row.secondFactor === "SSO" ? ssoRecheckDueAt(row.sso, row.createdAt) : null;
    if (due && due.getTime() <= now) return null;
    if (!policy.enabled || !roleAllowed(policy, { isOwner: user.isOwner, roleId: user.roleId })) return null;
    return accessOfUser(user, workspaceOrgId);
  };
}

function closeQuietly(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
  try {
    controller.close();
    return true;
  } catch {
    return false;
  }
}

export function liveStream(input: {
  sessionId: string;
  access: LiveAccess;
  signal: AbortSignal;
  topics?: readonly LiveTopic[];
  workspaceOrgId?: string | null;
  heartbeatMs?: number;
  accessCheckMs?: number;
  loadSnapshot?: () => Promise<UpdaterSnapshot>;
  checkAccess?: (sessionId: string, now: number) => Promise<LiveAccess | null>;
  feeds?: Partial<Record<LiveTopic, LiveFeed<unknown>>>;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const loadSnapshot = input.loadSnapshot ?? (() => updaterSnapshot());
  const checkAccess = input.checkAccess ?? liveSessionAccess(input.workspaceOrgId ?? null);
  const feeds = input.feeds ?? LIVE_FEEDS;
  const topics = new Map<LiveTopic, { key: string; stop: () => void }>();
  let access = input.access;
  let latest: UpdaterSnapshot | null = null;
  let lastSent = "";
  let lastAccess = "";
  let accessCheckedAt = Date.now();
  let closed = false;
  let unsubscribe = () => {};
  let release = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  function stop(closeStream: boolean) {
    if (closed) return;
    closed = true;
    for (const topic of topics.values()) topic.stop();
    topics.clear();
    unsubscribe();
    release();
    clearInterval(heartbeat);
    input.signal.removeEventListener("abort", onAbort);
    if (closeStream && controllerRef) closeQuietly(controllerRef);
  }

  function onAbort() {
    stop(true);
  }

  function send(text: string) {
    if (closed || !controllerRef) return;
    try {
      controllerRef.enqueue(encoder.encode(text));
    } catch {
      stop(false);
    }
  }

  function deliver(snapshot: UpdaterSnapshot) {
    latest = snapshot;
    const json = JSON.stringify(livePayload(snapshot, access));
    if (json === lastSent) return;
    lastSent = json;
    send(sseEvent("status", json));
  }

  function sendAccess() {
    if (!access.key || access.key === lastAccess) return;
    lastAccess = access.key;
    send(sseEvent("access", JSON.stringify({ key: access.key })));
  }

  function syncTopics() {
    for (const topic of input.topics ?? []) {
      const feed = feeds[topic];
      if (!feed || closed) continue;
      const allowed = hasPerm(access.viewer.permissions, feed.permission) && !(feed.platformOnly && access.viewer.scope.orgId);
      const key = allowed ? feed.scopeKey(access.viewer.scope) : "";
      const current = topics.get(topic);
      if (current?.key === key) continue;
      if (current) {
        current.stop();
        topics.delete(topic);
      }
      if (!allowed) {
        if (current) send(sseEvent(topic, JSON.stringify({ revoked: true })));
        continue;
      }
      const stopTopic = subscribeTopic(feed, access.viewer.scope, (json) => send(sseEvent(topic, json)));
      topics.set(topic, { key, stop: stopTopic });
    }
  }

  async function recheckAccess(now: number) {
    accessCheckedAt = now;
    try {
      const next = await checkAccess(input.sessionId, now);
      if (!next) {
        send(sseEvent("expired", "{}"));
        stop(true);
        return;
      }
      access = next;
      sendAccess();
      if (latest) deliver(latest);
      syncTopics();
    } catch (err) {
      logger.warn("live.access_check_failed", errorFields(err));
    }
  }

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      controllerRef = controller;
      if (input.signal.aborted) {
        stop(true);
        return;
      }
      input.signal.addEventListener("abort", onAbort, { once: true });
      release = holdLiveStream(() => {
        send(sseEvent("restart", "{}"));
        stop(true);
      });
      if (closed) return;
      send(`retry: ${LIVE_RETRY_MS}\n\n`);
      try {
        deliver(await loadSnapshot());
      } catch (err) {
        logger.warn("live.snapshot_failed", errorFields(err));
      }
      if (closed) return;
      sendAccess();
      unsubscribe = subscribeLive(deliver);
      syncTopics();
      heartbeat = setInterval(() => {
        const now = Date.now();
        send(sseEvent("ping", String(now)));
        if (now - accessCheckedAt >= (input.accessCheckMs ?? LIVE_ACCESS_RECHECK_MS)) void recheckAccess(now);
      }, input.heartbeatMs ?? LIVE_HEARTBEAT_MS);
    },
    cancel() {
      stop(false);
    },
  });
}
