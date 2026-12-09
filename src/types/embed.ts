import type { Permission } from "@/types/auth";
import type { ScopeKind } from "@/types/console";

export const EMBED_METRICS = [
  "spend",
  "requests",
  "tokens",
  "error_rate",
  "active_keys",
  "company_budget",
  "subscription_usage",
  "providers_online",
] as const;
export type EmbedMetric = (typeof EMBED_METRICS)[number];

export const EMBED_PERIODS = ["today", "7d", "30d", "month"] as const;
export type EmbedPeriod = (typeof EMBED_PERIODS)[number];

export const EMBED_THEMES = ["auto", "light", "dark"] as const;
export type EmbedTheme = (typeof EMBED_THEMES)[number];

export const EMBED_LOCALES = ["auto", "en", "de"] as const;
export type EmbedLocale = (typeof EMBED_LOCALES)[number];

export const EMBED_SIZES = ["compact", "large"] as const;
export type EmbedSize = (typeof EMBED_SIZES)[number];

export const EMBED_VISUALS = ["none", "sparkline", "meter"] as const;
export type EmbedVisual = (typeof EMBED_VISUALS)[number];

export type EmbedTargetKind = "company" | "account";

export type EmbedValueFormat = "money" | "integer" | "compact" | "percent";

export type EmbedMetricSpec = {
  permission: Permission;
  scopes: readonly ScopeKind[];
  periodic: boolean;
  format: EmbedValueFormat;
  visuals: readonly EmbedVisual[];
  target: EmbedTargetKind | null;
};

export type EmbedDisplay = {
  title: string;
  theme: EmbedTheme;
  transparent: boolean;
  locale: EmbedLocale;
  size: EmbedSize;
  visual: EmbedVisual;
};

export type EmbedConfig = EmbedDisplay & {
  metric: EmbedMetric;
  period: EmbedPeriod;
  target: string | null;
};

export type EmbedWidgetInput = EmbedConfig & {
  origins: string[];
  expiresAt: string | null;
};

export type EmbedReading = {
  value: number;
  total?: number;
  ratio?: number | null;
  series?: number[];
  resetsAt?: string | null;
};

export type EmbedSnapshot = { state: "ok"; at: number; reading: EmbedReading } | { state: "unavailable"; at: number };

export type EmbedWidgetView = EmbedWidgetInput & {
  id: string;
  enabled: boolean;
  orgId: string | null;
  createdById: string | null;
  createdBy: string | null;
  own: boolean;
  createdAt: string;
  updatedAt: string;
  rotatedAt: string | null;
  lastViewedAt: string | null;
};

export type EmbedTargetOption = { id: string; label: string };

export type EmbedWidgetsPayload = {
  scope: ScopeKind;
  widgets: EmbedWidgetView[];
  metrics: EmbedMetric[];
  targets: { company: EmbedTargetOption[]; account: EmbedTargetOption[] };
  oversees: boolean;
};

export type EmbedWidgetIssued = { payload: EmbedWidgetsPayload; id: string; url: string };
