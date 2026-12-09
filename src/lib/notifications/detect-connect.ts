import "server-only";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { clampText, loadDetectionState, storeDetectionState } from "@/lib/notifications/detection";
import { publishNotifications } from "@/lib/notifications/publish";
import type { NotificationAudience, NotificationDraft } from "@/types/notifications";

const AUDIENCE: NotificationAudience = {
  kind: "permission",
  permission: PERMISSIONS.PROVIDERS_READ,
  orgId: null,
  platformOnly: true,
};

const REFUSAL_WINDOW_MS = 60_000;

export async function notifyInviteRefused(share: { id: string; label: string }, peer: string, now: number): Promise<number> {
  return publishNotifications({
    type: "connect_invite_refused",
    params: { label: clampText(share.label), peer: clampText(peer) },
    target: { kind: "connect-share", id: share.id },
    audience: AUDIENCE,
    dedupeKey: `connect_invite_refused:${share.id}:${Math.floor(now / REFUSAL_WINDOW_MS)}`,
  });
}

export async function notifyConnectTransitions(now = new Date()): Promise<number> {
  const [links, shares, accounts] = await Promise.all([
    db.orm.public.ConnectLink.select("id", "label", "status", "hostName").all(),
    db.orm.public.ConnectShare.select("id", "label", "lastSeenAt").all(),
    db.orm.public.ConnectAccount.select("providerId", "status")
      .include("link", (link) => link.select("id", "label", "hostName"))
      .all(),
  ]);
  const { state: previous, first } = await loadDetectionState("notify_connect");
  const next: Record<string, string> = {};
  const drafts: NotificationDraft[] = [];
  const at = now.toISOString();
  for (const link of links) {
    const key = `link:${link.id}`;
    next[key] = link.status;
    const changed = (previous[key] ?? "active") !== link.status;
    if (first || !changed || (link.status !== "revoked" && link.status !== "error")) continue;
    const type = link.status === "revoked" ? "connect_link_revoked" : "connect_link_error";
    drafts.push({
      type,
      params: { label: clampText(link.label), ...(link.hostName ? { host: clampText(link.hostName) } : {}) },
      target: { kind: "connect-link", id: link.id },
      audience: AUDIENCE,
      dedupeKey: `${type}:${link.id}:${at}`,
    });
  }
  for (const share of shares) {
    const key = `share:${share.id}`;
    if (!share.lastSeenAt) continue;
    next[key] = "used";
    if (first || previous[key] === "used") continue;
    drafts.push({
      type: "connect_share_first_use",
      params: { label: clampText(share.label) },
      target: { kind: "connect-share", id: share.id },
      audience: AUDIENCE,
      dedupeKey: `connect_share_first_use:${share.id}`,
    });
  }
  for (const account of accounts) {
    const key = `account:${account.providerId}`;
    next[key] = account.status;
    if (first || (previous[key] ?? "active") !== "active" || account.status === "active" || !account.link) continue;
    drafts.push({
      type: "connect_account_withheld",
      params: {
        label: clampText(account.link.label),
        ...(account.link.hostName ? { host: clampText(account.link.hostName) } : {}),
      },
      target: { kind: "connect-link", id: account.link.id },
      audience: AUDIENCE,
      dedupeKey: `connect_account_withheld:${account.providerId}:${at}`,
    });
  }
  const written = drafts.length ? await publishNotifications(drafts) : 0;
  await storeDetectionState("notify_connect", previous, next);
  return written;
}
