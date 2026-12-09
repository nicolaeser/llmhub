import type { Permission } from "@/types/auth";

export const NOTIFICATION_CATEGORIES = [
  "budgets",
  "limits",
  "keys",
  "providers",
  "spend",
  "traffic",
  "models",
  "security",
  "safety",
  "updates",
  "system",
  "digest",
] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export type NotificationSeverity = "info" | "warning" | "critical";

export type NotificationParamValue =
  | string
  | number
  | boolean
  | null
  | string[]
  | { alias: string; spend: number }[];

export type NotificationParams = Record<string, NotificationParamValue>;

export const NOTIFICATION_TARGET_KINDS = [
  "key",
  "company",
  "department",
  "project",
  "person",
  "console-user",
  "provider",
  "subscription-account",
  "models",
  "usage",
  "logs",
  "account-security",
  "updates",
  "settings",
  "connect-link",
  "connect-share",
] as const;

export type NotificationTargetKind = (typeof NOTIFICATION_TARGET_KINDS)[number];

export type NotificationTarget = {
  kind: NotificationTargetKind;
  id: string;
  params?: Record<string, string>;
};

export type NotificationAudience =
  | { kind: "self"; userId: string }
  | {
      kind: "permission";
      permission: Permission;
      orgId: string | null;
      platformOnly?: boolean;
      owners?: string[];
      exclude?: string[];
    };

export type NotificationDraft = {
  type: string;
  params: NotificationParams;
  target: NotificationTarget | null;
  audience: NotificationAudience;
  dedupeKey: string;
  severity?: NotificationSeverity;
};

export type NotificationItem = {
  id: string;
  category: NotificationCategory;
  type: string;
  severity: NotificationSeverity;
  createdAt: string;
  readAt: string | null;
  title: string;
  body: string;
  params: NotificationParams;
  target: NotificationTarget | null;
};

export type NotificationPage = {
  items: NotificationItem[];
  unread: number;
  head: string | null;
  next: string | null;
  more: boolean;
};

export type NotificationDigestMode = "off" | "daily" | "weekly";

export type NotificationUserSettings = {
  quietHours: { enabled: boolean; start: string; end: string; timeZone: string };
  mutedUntil: string | null;
  digest: NotificationDigestMode;
  budgetThresholds: number[] | null;
  limitThresholds: number[] | null;
};

export type NotificationCategoryPreference = {
  id: NotificationCategory;
  available: boolean;
  inApp: boolean;
  push: boolean;
};

export type NotificationPreferences = {
  categories: NotificationCategoryPreference[];
  push: { instanceEnabled: boolean; deviceRegistered: boolean };
  settings: NotificationUserSettings;
};

export type NotificationReader = {
  id: string;
  orgId: string | null;
  isOwner: boolean;
  blocked: boolean;
  permissions: Permission[];
};

export type StoredNotification = {
  id: string;
  userId: string;
  category: string;
  type: string;
  severity: string;
  params: unknown;
  subjectType: string;
  subjectId: string;
  subjectParams: unknown;
  orgId: string | null;
  permission: string | null;
  createdAt: Date;
  readAt: Date | null;
};
