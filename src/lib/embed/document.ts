import "server-only";
import { EMBED_METRIC_SPECS } from "@/lib/embed/catalog";
import { embedMotion } from "@/lib/embed/motion";
import { embedRuntime, type EmbedBoot, type EmbedPayload } from "@/lib/embed/runtime";
import { SPARK_HEIGHT, type EmbedView } from "@/lib/embed/view";
import type { EmbedConfig } from "@/types/embed";

const MAX_POLL_MS = 5 * 60_000;

const LIGHT = [
  "--background:oklch(0.982 0.002 277)",
  "--surface:oklch(1 0 0)",
  "--foreground:oklch(0.2 0.014 277)",
  "--muted:oklch(0.515 0.016 277)",
  "--default:oklch(0.953 0.005 277)",
  "--accent:oklch(0.535 0.22 276)",
  "--warning:oklch(0.535 0.12 56)",
  "--danger:oklch(0.535 0.2 25)",
  "--border:oklch(0.25 0.015 277 / 0.12)",
].join(";");

const DARK = [
  "--background:oklch(0.158 0.005 277)",
  "--surface:oklch(0.193 0.006 277)",
  "--foreground:oklch(0.965 0.003 277)",
  "--muted:oklch(0.715 0.012 277)",
  "--default:oklch(0.25 0.007 277)",
  "--accent:oklch(0.67 0.165 274)",
  "--warning:oklch(0.82 0.13 78)",
  "--danger:oklch(0.69 0.18 23)",
  "--border:oklch(1 0 0 / 0.1)",
].join(";");

const STYLES = [
  `:root{${LIGHT}}`,
  `:root[data-theme=dark]{${DARK}}`,
  `@media (prefers-color-scheme:dark){:root[data-theme=auto]{${DARK}}}`,
  "*{box-sizing:border-box}",
  "html,body{margin:0;height:100%}",
  "body{background:var(--surface);color:var(--foreground);font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;-webkit-font-smoothing:antialiased}",
  ":root[data-transparent] body{background:transparent}",
  "main{display:flex;flex-direction:column;justify-content:center;gap:4px;height:100%;padding:16px 20px;min-width:0}",
  "p{margin:0;min-width:0;overflow-wrap:anywhere}",
  ".label{font-size:13px;line-height:18px;font-weight:500;color:var(--muted)}",
  ".value{position:relative;display:grid;font-size:30px;line-height:36px;font-weight:600;letter-spacing:-0.02em;font-variant-numeric:tabular-nums}",
  ".value>span{grid-area:1/1}",
  ".final{opacity:0;user-select:none}",
  ".hint{font-size:12px;line-height:16px;color:var(--muted)}",
  ".visual{margin-top:8px;width:100%;height:28px;display:block}",
  ".meter{height:8px}",
  ".track{fill:var(--default)}",
  ".fill{fill:var(--accent)}",
  "[data-tone=warning] .fill{fill:var(--warning)}",
  "[data-tone=danger] .fill{fill:var(--danger)}",
  ".line{fill:none;stroke:var(--accent);stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}",
  ".area{fill:var(--accent);opacity:0.14}",
  "[data-state=unavailable] .value,[data-state=unavailable] .visual{display:none}",
  "[data-stale=true] .hint::after{content:' \\2022';color:var(--warning)}",
  "body[data-size=large] main{gap:6px;padding:24px 28px}",
  "body[data-size=large] .label{font-size:16px;line-height:22px}",
  "body[data-size=large] .value{font-size:52px;line-height:60px}",
  "body[data-size=large] .hint{font-size:14px;line-height:20px}",
  "body[data-size=large] .visual{height:44px;margin-top:12px}",
  "body[data-size=large] .meter{height:12px}",
].join("");

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
}

export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function embedPayload(view: EmbedView, config: EmbedConfig, locale: string): EmbedPayload {
  if (view.state !== "ok") return { state: "unavailable", hint: view.hint };
  return {
    state: "ok",
    value: view.value,
    text: view.text,
    hint: view.hint,
    meter: view.meter,
    tone: view.tone,
    spark: view.spark,
    motion: embedMotion(locale, EMBED_METRIC_SPECS[config.metric].format, view.value),
  };
}

function visual(config: EmbedConfig, view: EmbedView): string {
  if (config.visual === "meter") {
    const width = view.state === "ok" && view.meter !== null ? Math.round(view.meter * 1000) / 10 : 0;
    return `<svg class="visual meter" aria-hidden="true" focusable="false"><rect class="track" width="100%" height="100%" rx="4"></rect><rect class="fill" data-fill width="${width}%" height="100%" rx="4"></rect></svg>`;
  }
  if (config.visual === "sparkline") {
    const spark = view.state === "ok" ? view.spark : null;
    return `<svg class="visual" viewBox="0 0 100 ${SPARK_HEIGHT}" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path class="area" data-area d="${escapeHtml(spark?.area ?? "")}"></path><path class="line" data-line d="${escapeHtml(spark?.line ?? "")}"></path></svg>`;
  }
  return "";
}

export function embedDocument(input: {
  config: EmbedConfig;
  view: EmbedView;
  locale: string;
  nonce: string;
  dataUrl: string | null;
  pollMs: number;
  gone: string;
}): string {
  const { config, view } = input;
  const format = EMBED_METRIC_SPECS[config.metric].format;
  const value = view.state === "ok" ? view.value : null;
  const boot: EmbedBoot = {
    dataUrl: input.dataUrl,
    pollMs: input.pollMs,
    maxPollMs: MAX_POLL_MS,
    locale: input.locale,
    value,
    motion: value === null ? null : embedMotion(input.locale, format, value),
    gone: input.gone,
  };
  const text = view.state === "ok" ? view.text : "";
  const tone = view.state === "ok" ? view.tone : "accent";
  const html = [
    "<!doctype html>",
    `<html lang="${escapeHtml(input.locale)}" data-theme="${escapeHtml(config.theme)}"${config.transparent ? " data-transparent" : ""}>`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="robots" content="noindex,nofollow">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(view.label)}</title>`,
    `<style nonce="${input.nonce}">${STYLES}</style>`,
    "</head>",
    `<body data-size="${escapeHtml(config.size)}">`,
    `<main data-root data-state="${view.state}" data-tone="${tone}" data-stale="false">`,
    `<p class="label">${escapeHtml(view.label)}</p>`,
    `<p class="value"><span class="final" data-final aria-live="polite">${escapeHtml(text)}</span><span data-value aria-hidden="true">${escapeHtml(text)}</span></p>`,
    `<p class="hint" data-hint>${escapeHtml(view.hint)}</p>`,
    visual(config, view),
    "</main>",
    `<script nonce="${input.nonce}">(${embedRuntime.toString()})(${scriptJson(boot)});</script>`,
    "</body>",
    "</html>",
  ];
  return html.join("");
}
