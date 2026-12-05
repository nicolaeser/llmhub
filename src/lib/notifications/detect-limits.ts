import "server-only";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { activeReaders, recipientsAmong } from "@/lib/notifications/audience";
import {
  accountLabel,
  DEFAULT_LIMIT_THRESHOLDS,
  highestCrossed,
  loadDetectionState,
  storeDetectionState,
  userThresholds,
} from "@/lib/notifications/detection";
import { writeNotifications, type NotificationEntry } from "@/lib/notifications/publish";
import type { NotificationAudience } from "@/types/notifications";

type WindowReading = {
  providerId: string;
  provider: string;
  account: string;
  key: string;
  label: string;
  pct: number;
  resetsAt: string;
};

const AUDIENCE: NotificationAudience = {
  kind: "permission",
  permission: PERMISSIONS.PROVIDERS_READ,
  orgId: null,
  platformOnly: true,
};

function readings(row: {
  providerId: string;
  limits: unknown;
  provider: { kind: string; login: { account: string } | null; connect: { account: string } | null } | null;
}): WindowReading[] {
  const provider = row.provider;
  if (!provider) return [];
  const windows = (row.limits as { windows?: unknown } | null)?.windows;
  if (!Array.isArray(windows)) return [];
  return windows.flatMap((entry) => {
    const window = entry as Record<string, unknown>;
    const scope = typeof window.scope === "string" ? window.scope : "";
    const key = typeof window.key === "string" && window.key ? window.key : scope;
    const used = typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) ? window.usedPercent : 0;
    if (!key) return [];
    return [
      {
        providerId: row.providerId,
        provider: provider.kind,
        account: accountLabel(provider.login?.account ?? provider.connect?.account),
        key,
        label: typeof window.label === "string" && window.label ? window.label.slice(0, 60) : scope.slice(0, 60),
        pct: window.limitReached === true ? Math.max(100, used) : used,
        resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : "",
      },
    ];
  });
}

function stamp(value: string | undefined): { resetsAt: string; peak: number } | null {
  if (!value) return null;
  const at = value.lastIndexOf("|");
  return { resetsAt: value.slice(0, at), peak: Number(value.slice(at + 1)) || 0 };
}

export async function notifyLimitWindows(): Promise<number> {
  const rows = await db.orm.public.ProviderLimitSnapshot.select("providerId", "limits")
    .include("provider", (provider) =>
      provider
        .select("kind")
        .include("login", (login) => login.select("account"))
        .include("connect", (connect) => connect.select("account")),
    )
    .all();
  const { state: previous } = await loadDetectionState("notify_limits");
  const readers = await activeReaders();
  const recipients = recipientsAmong(readers, AUDIENCE);
  const thresholds = await userThresholds(recipients.map((recipient) => recipient.userId));
  const own = (userId: string) => thresholds.get(userId)?.limit ?? [...DEFAULT_LIMIT_THRESHOLDS];
  const next: Record<string, string> = {};
  const entries: NotificationEntry[] = [];
  for (const reading of rows.flatMap(readings)) {
    const id = `${reading.providerId}:${reading.key}`;
    const before = stamp(previous[id]);
    const samePeriod = before?.resetsAt === reading.resetsAt;
    next[id] = `${reading.resetsAt}|${Math.round(Math.max(samePeriod ? (before?.peak ?? 0) : 0, reading.pct))}`;
    const params = {
      provider: reading.provider,
      account: reading.account,
      window: reading.label,
      usedPct: Math.round(reading.pct),
      resetsAt: reading.resetsAt || null,
    };
    const target = { kind: "subscription-account" as const, id: reading.providerId };
    if (before && !samePeriod) {
      const notified = recipients.filter((recipient) => highestCrossed(before.peak, own(recipient.userId)) !== null);
      if (notified.length) {
        entries.push({
          draft: {
            type: "limit_reset",
            params,
            target,
            audience: AUDIENCE,
            dedupeKey: `limit_reset:${id}:${before.resetsAt}`,
          },
          recipients: notified,
        });
      }
    }
    for (const recipient of recipients) {
      const threshold = highestCrossed(reading.pct, own(recipient.userId));
      if (threshold === null) continue;
      entries.push({
        draft: {
          type: threshold >= 100 ? "limit_exhausted" : "limit_near",
          params,
          target,
          audience: AUDIENCE,
          dedupeKey: `limit:${id}:${reading.resetsAt}:${threshold}`,
        },
        recipients: [recipient],
      });
    }
  }
  const written = await writeNotifications(entries);
  await storeDetectionState("notify_limits", previous, next);
  return written.length;
}
