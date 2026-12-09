import { formats } from "@/i18n/formats";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import {
  EMBED_METRICS,
  type EmbedConfig,
  type EmbedMetric,
  type EmbedMetricSpec,
  type EmbedSize,
  type EmbedValueFormat,
  type EmbedVisual,
} from "@/types/embed";
import type { Permission } from "@/types/auth";
import type { ScopeKind } from "@/types/console";

const BOTH: readonly ScopeKind[] = ["platform", "company"];

export const EMBED_METRIC_SPECS: Record<EmbedMetric, EmbedMetricSpec> = {
  spend: {
    permission: PERMISSIONS.SPEND_READ,
    scopes: BOTH,
    periodic: true,
    format: "money",
    visuals: ["none", "sparkline"],
    target: null,
  },
  requests: {
    permission: PERMISSIONS.SPEND_READ,
    scopes: BOTH,
    periodic: true,
    format: "integer",
    visuals: ["none", "sparkline"],
    target: null,
  },
  tokens: {
    permission: PERMISSIONS.SPEND_READ,
    scopes: BOTH,
    periodic: true,
    format: "compact",
    visuals: ["none", "sparkline"],
    target: null,
  },
  error_rate: {
    permission: PERMISSIONS.SPEND_READ,
    scopes: BOTH,
    periodic: true,
    format: "percent",
    visuals: ["none", "sparkline"],
    target: null,
  },
  active_keys: {
    permission: PERMISSIONS.KEYS_READ,
    scopes: BOTH,
    periodic: false,
    format: "integer",
    visuals: ["none", "meter"],
    target: null,
  },
  company_budget: {
    permission: PERMISSIONS.TENANCY_READ,
    scopes: BOTH,
    periodic: false,
    format: "money",
    visuals: ["none", "meter"],
    target: "company",
  },
  subscription_usage: {
    permission: PERMISSIONS.PROVIDERS_READ,
    scopes: ["platform"],
    periodic: false,
    format: "percent",
    visuals: ["none", "meter"],
    target: "account",
  },
  providers_online: {
    permission: PERMISSIONS.PROVIDERS_READ,
    scopes: ["platform"],
    periodic: false,
    format: "integer",
    visuals: ["none", "meter"],
    target: null,
  },
};

export function numberFormat(format: EmbedValueFormat): Intl.NumberFormatOptions {
  return formats.number[format];
}

export const EMBED_FRAME_SIZES: Record<EmbedSize, { width: number; height: number; visualHeight: number }> = {
  compact: { width: 320, height: 120, visualHeight: 40 },
  large: { width: 480, height: 220, visualHeight: 64 },
};

export function isEmbedMetric(value: unknown): value is EmbedMetric {
  return typeof value === "string" && (EMBED_METRICS as readonly string[]).includes(value);
}

export function metricAllowed(metric: EmbedMetric, permissions: readonly Permission[], scope: ScopeKind): boolean {
  const spec = EMBED_METRIC_SPECS[metric];
  return spec.scopes.includes(scope) && hasPerm(permissions, spec.permission);
}

export function allowedMetrics(permissions: readonly Permission[], scope: ScopeKind): EmbedMetric[] {
  return EMBED_METRICS.filter((metric) => metricAllowed(metric, permissions, scope));
}

export function targetRequired(metric: EmbedMetric, scope: ScopeKind): boolean {
  const target = EMBED_METRIC_SPECS[metric].target;
  return target === "account" || (target === "company" && scope === "platform");
}

export function visualFor(metric: EmbedMetric, visual: EmbedVisual): EmbedVisual {
  return EMBED_METRIC_SPECS[metric].visuals.includes(visual) ? visual : "none";
}

export function frameSize(config: Pick<EmbedConfig, "size" | "visual">): { width: number; height: number } {
  const size = EMBED_FRAME_SIZES[config.size];
  return { width: size.width, height: size.height + (config.visual === "none" ? 0 : size.visualHeight) };
}

export function normalizeConfig<T extends EmbedConfig>(config: T, scope: ScopeKind): T {
  const spec = EMBED_METRIC_SPECS[config.metric];
  return {
    ...config,
    period: spec.periodic ? config.period : "today",
    target: spec.target && targetRequired(config.metric, scope) ? config.target : null,
    visual: visualFor(config.metric, config.visual),
    title: config.title.trim(),
  };
}
