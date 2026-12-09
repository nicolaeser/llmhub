import { EMBED_METRIC_SPECS, frameSize, normalizeConfig } from "@/lib/embed/catalog";
import type { ScopeKind } from "@/types/console";
import type { EmbedConfig, EmbedMetric, EmbedWidgetInput, EmbedWidgetView } from "@/types/embed";

export const PREVIEW_PATH = "/internal-api/embed/preview";
export const EXPIRY_DAYS = [0, 30, 90, 365] as const;
export const KEEP_EXPIRY = "keep";
const DAY_MS = 86_400_000;

export type WidgetStatus = "active" | "disabled" | "expired";

export type WidgetDraft = EmbedConfig & { origins: string[]; expiry: string; expiresAt: string | null };

export function defaultDraft(metric: EmbedMetric): WidgetDraft {
  return {
    metric,
    period: "today",
    target: null,
    title: "",
    theme: "auto",
    transparent: false,
    locale: "auto",
    size: "compact",
    visual: "none",
    origins: [],
    expiry: "0",
    expiresAt: null,
  };
}

export function draftOf(widget: EmbedWidgetView): WidgetDraft {
  return {
    metric: widget.metric,
    period: widget.period,
    target: widget.target,
    title: widget.title,
    theme: widget.theme,
    transparent: widget.transparent,
    locale: widget.locale,
    size: widget.size,
    visual: widget.visual,
    origins: widget.origins,
    expiry: widget.expiresAt ? KEEP_EXPIRY : "0",
    expiresAt: widget.expiresAt,
  };
}

export function draftInput(draft: WidgetDraft, scope: ScopeKind, now: number): EmbedWidgetInput {
  const config = normalizeConfig(draft, scope);
  const days = Number(draft.expiry);
  const expiresAt =
    draft.expiry === KEEP_EXPIRY ? draft.expiresAt : days > 0 ? new Date(now + days * DAY_MS).toISOString() : null;
  return {
    metric: config.metric,
    period: config.period,
    target: config.target,
    title: config.title,
    theme: config.theme,
    transparent: config.transparent,
    locale: config.locale,
    size: config.size,
    visual: config.visual,
    origins: draft.origins,
    expiresAt,
  };
}

export function previewHref(config: EmbedConfig): string {
  const params = new URLSearchParams({
    metric: config.metric,
    period: config.period,
    title: config.title.trim(),
    theme: config.theme,
    locale: config.locale,
    size: config.size,
    visual: config.visual,
  });
  if (config.target) params.set("target", config.target);
  if (config.transparent) params.set("transparent", "1");
  return `${PREVIEW_PATH}?${params}`;
}

export function widgetStatus(widget: Pick<EmbedWidgetView, "enabled" | "expiresAt">, now: number): WidgetStatus {
  if (!widget.enabled) return "disabled";
  if (widget.expiresAt && new Date(widget.expiresAt).getTime() <= now) return "expired";
  return "active";
}

export function hasPeriod(metric: EmbedMetric): boolean {
  return EMBED_METRIC_SPECS[metric].periodic;
}

export function iframeSnippet(url: string, config: Pick<EmbedConfig, "size" | "visual">, title: string): string {
  const { width, height } = frameSize(config);
  const escaped = title.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<iframe src="${url}" title="${escaped}" width="${width}" height="${height}" style="border:0;border-radius:12px;max-width:100%" loading="lazy" referrerpolicy="no-referrer"></iframe>`;
}

export function matchesWidget(text: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || text.toLowerCase().includes(needle);
}
