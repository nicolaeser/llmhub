import "server-only";
import db from "@/lib/db/prisma";
import { mobileAppSettings } from "@/lib/settings/mobile-app";
import { categoryAvailable } from "@/lib/notifications/feed";
import { thresholdList } from "@/lib/notifications/detection";
import type { JsonValue } from "@/lib/db/types";
import type { AuthenticatedSession } from "@/types/auth";
import {
  NOTIFICATION_CATEGORIES,
  type NotificationCategory,
  type NotificationDigestMode,
  type NotificationPreferences,
  type NotificationUserSettings,
} from "@/types/notifications";

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationUserSettings = {
  quietHours: { enabled: false, start: "22:00", end: "07:00", timeZone: "UTC" },
  mutedUntil: null,
  digest: "off",
  budgetThresholds: null,
  limitThresholds: null,
};

type SettingsRow = {
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  quietTimeZone: string;
  mutedUntil: Date | null;
  digest: string;
  budgetThresholds: unknown;
  limitThresholds: unknown;
};

export function settingsOfRow(row: SettingsRow | null): NotificationUserSettings {
  if (!row) return DEFAULT_NOTIFICATION_SETTINGS;
  const digest: NotificationDigestMode = row.digest === "daily" || row.digest === "weekly" ? row.digest : "off";
  return {
    quietHours: { enabled: row.quietEnabled, start: row.quietStart, end: row.quietEnd, timeZone: row.quietTimeZone },
    mutedUntil: row.mutedUntil?.toISOString() ?? null,
    digest,
    budgetThresholds: thresholdList(row.budgetThresholds),
    limitThresholds: thresholdList(row.limitThresholds),
  };
}

const jsonList = (value: number[] | null): JsonValue => value;

function rowOfSettings(settings: NotificationUserSettings) {
  return {
    quietEnabled: settings.quietHours.enabled,
    quietStart: settings.quietHours.start,
    quietEnd: settings.quietHours.end,
    quietTimeZone: settings.quietHours.timeZone,
    mutedUntil: settings.mutedUntil ? new Date(settings.mutedUntil) : null,
    digest: settings.digest,
    budgetThresholds: jsonList(settings.budgetThresholds),
    limitThresholds: jsonList(settings.limitThresholds),
  };
}

export async function loadNotificationSettings(userId: string): Promise<NotificationUserSettings> {
  return settingsOfRow(await db.orm.public.NotificationSettings.where({ userId }).first());
}

export async function loadNotificationPreferences(session: AuthenticatedSession): Promise<NotificationPreferences> {
  const [rows, settings, device, policy] = await Promise.all([
    db.orm.public.NotificationPreference.where({ userId: session.user.id }).all(),
    loadNotificationSettings(session.user.id),
    db.orm.public.PushDevice.where({ sessionId: session.sessionId }).select("id").first(),
    mobileAppSettings(),
  ]);
  const stored = new Map(rows.map((row) => [row.category, row]));
  return {
    categories: NOTIFICATION_CATEGORIES.map((id) => {
      const row = stored.get(id);
      return {
        id,
        available: categoryAvailable(session, id),
        inApp: id === "security" ? true : (row?.inApp ?? true),
        push: row?.push ?? true,
      };
    }),
    push: { instanceEnabled: policy.push, deviceRegistered: Boolean(device) },
    settings,
  };
}

export async function saveNotificationPreferences(
  session: AuthenticatedSession,
  input: {
    categories?: Partial<Record<NotificationCategory, { inApp: boolean; push: boolean }>>;
    settings?: Partial<NotificationUserSettings>;
  },
): Promise<NotificationPreferences> {
  const userId = session.user.id;
  const categories = Object.entries(input.categories ?? {}).flatMap(([category, preference]) =>
    preference ? [{ category, inApp: category === "security" ? true : preference.inApp, push: preference.push }] : [],
  );
  const settings = input.settings ? rowOfSettings({ ...(await loadNotificationSettings(userId)), ...input.settings }) : null;
  if (categories.length || settings) {
    await db.transaction(async (tx) => {
      for (const { category, inApp, push } of categories) {
        await tx.orm.public.NotificationPreference.upsert({
          create: { userId, category, inApp, push },
          update: { inApp, push },
        });
      }
      if (settings) await tx.orm.public.NotificationSettings.upsert({ create: { userId, ...settings }, update: settings });
    });
  }
  return loadNotificationPreferences(session);
}

export async function muteNotifications(session: AuthenticatedSession, minutes: number): Promise<{ mutedUntil: string }> {
  const mutedUntil = new Date(Date.now() + minutes * 60_000);
  await db.orm.public.NotificationSettings.upsert({
    create: { userId: session.user.id, mutedUntil },
    update: { mutedUntil },
  });
  return { mutedUntil: mutedUntil.toISOString() };
}

export async function unmuteNotifications(session: AuthenticatedSession): Promise<void> {
  await db.orm.public.NotificationSettings.where({ userId: session.user.id }).updateAndCount({ mutedUntil: null });
}

export async function registerPushDevice(
  session: AuthenticatedSession,
  input: { pushToken: string; locale: "en" | "de"; registrationId: string; label: string },
): Promise<{ registered: true }> {
  const data = {
    token: input.pushToken,
    locale: input.locale,
    registrationId: input.registrationId,
    label: input.label,
  };
  await db.transaction(async (tx) => {
    const updated = await tx.orm.public.PushDevice.where({ sessionId: session.sessionId }).updateAndCount(data);
    if (updated) return;
    await tx.orm.public.PushDevice.createAndCount([{ sessionId: session.sessionId, userId: session.user.id, ...data }], {
      onConflict: "skip",
      conflictOn: ["sessionId"],
    });
  });
  return { registered: true };
}

export async function removePushDevice(session: AuthenticatedSession): Promise<void> {
  await db.orm.public.PushDevice.where({ sessionId: session.sessionId }).deleteAndCount();
}
