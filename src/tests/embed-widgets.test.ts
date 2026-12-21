import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { allowedMetrics, frameSize, metricAllowed, normalizeConfig, targetRequired } from "@/lib/embed/catalog";
import { embedDocument, escapeHtml, scriptJson } from "@/lib/embed/document";
import { embedHeaders } from "@/lib/embed/headers";
import { frameAncestors, normalizeOrigin, normalizeOrigins } from "@/lib/embed/origins";
import { periodWindow, seriesValues } from "@/lib/embed/periods";
import { embedMotion } from "@/lib/embed/motion";
import { embedRuntime } from "@/lib/embed/runtime";
import { COUNT_SPRING } from "@/lib/utils/count-up";
import { embedTokenHash, embedUrl, isEmbedToken, newEmbedToken, sameTokenHash } from "@/lib/embed/tokens";
import { acceptedLocale, meterTone, sparkPaths } from "@/lib/embed/view";
import { permissions as allPermissions } from "@/lib/auth/permissions";
import type { Permission } from "@/types/auth";
import type { EmbedConfig } from "@/types/embed";

const CONFIG: EmbedConfig = {
  metric: "spend",
  period: "month",
  target: null,
  title: "",
  theme: "auto",
  transparent: false,
  locale: "auto",
  size: "compact",
  visual: "sparkline",
};

test("the metric catalog gates each number by its permission and scope", () => {
  const spendOnly: Permission[] = ["spend:read"];
  assert.deepEqual(allowedMetrics(spendOnly, "platform"), ["spend", "requests", "tokens", "error_rate"]);
  assert.deepEqual(allowedMetrics(["keys:read"], "company"), ["active_keys"]);
  assert.equal(metricAllowed("subscription_usage", allPermissions, "company"), false);
  assert.equal(metricAllowed("providers_online", allPermissions, "company"), false);
  assert.equal(metricAllowed("subscription_usage", ["providers:read"], "platform"), true);
  assert.equal(metricAllowed("company_budget", ["spend:read"], "company"), false);
  assert.deepEqual(allowedMetrics([], "platform"), []);
});

test("targets are required for subscription accounts and for platform company budgets only", () => {
  assert.equal(targetRequired("subscription_usage", "platform"), true);
  assert.equal(targetRequired("company_budget", "platform"), true);
  assert.equal(targetRequired("company_budget", "company"), false);
  assert.equal(targetRequired("spend", "platform"), false);
  const normalized = normalizeConfig(
    { ...CONFIG, metric: "active_keys", period: "30d", target: "x", visual: "sparkline", title: "  Keys " },
    "platform",
  );
  assert.equal(normalized.period, "today");
  assert.equal(normalized.target, null);
  assert.equal(normalized.visual, "none");
  assert.equal(normalized.title, "Keys");
  assert.equal(normalizeConfig({ ...CONFIG, metric: "company_budget", target: "org" }, "company").target, null);
  assert.equal(normalizeConfig({ ...CONFIG, metric: "company_budget", target: "org" }, "platform").target, "org");
});

test("frame sizes grow for large widgets and charts", () => {
  assert.deepEqual(frameSize({ size: "compact", visual: "none" }), { width: 320, height: 120 });
  assert.deepEqual(frameSize({ size: "compact", visual: "meter" }), { width: 320, height: 160 });
  assert.deepEqual(frameSize({ size: "large", visual: "sparkline" }), { width: 480, height: 284 });
});

test("origins normalize to scheme, host, and port and reject anything else", () => {
  assert.equal(normalizeOrigin("https://Intranet.Example.com/"), "https://intranet.example.com");
  assert.equal(normalizeOrigin(" http://wiki.local:8080 "), "http://wiki.local:8080");
  assert.equal(normalizeOrigin("https://example.com:443"), "https://example.com");
  assert.equal(normalizeOrigin("https://*.example.com"), "https://*.example.com");
  assert.equal(normalizeOrigin("https://bücher.example"), "https://xn--bcher-kva.example");
  for (const bad of [
    "*",
    "'self'",
    "'none'",
    "example.com",
    "ftp://example.com",
    "javascript:alert(1)",
    "https://example.com/path",
    "https://example.com?x=1",
    "https://example.com#x",
    "https://user:pass@example.com",
    "https://*.com",
    "https://*",
    "https://a.*.example.com",
    "https://[::1]",
    "https://exa mple.com",
    "https://example.com; script-src *",
    "https://example.com https://evil.example",
    "",
  ]) {
    assert.equal(normalizeOrigin(bad), null, bad);
  }
  assert.deepEqual(normalizeOrigins(["https://a.example", "https://A.example/", "", "nope"]), {
    origins: ["https://a.example"],
    invalid: ["nope"],
  });
});

test("frame-ancestors lists only valid origins and falls back to none", () => {
  assert.equal(frameAncestors([]), "'none'");
  assert.equal(frameAncestors(["https://a.example", "https://*.b.example"]), "https://a.example https://*.b.example");
  assert.equal(frameAncestors(["https://a.example; script-src *", "*"]), "'none'");
});

test("embed tokens are 256-bit, prefixed, stored only as their SHA-256 hash, and compared in constant time", () => {
  const { token, hash } = newEmbedToken();
  assert.match(token, /^lhw_[A-Za-z0-9_-]{43}$/);
  assert.equal(isEmbedToken(token), true);
  assert.equal(hash, createHash("sha256").update(token).digest("hex"));
  assert.equal(embedTokenHash(token), hash);
  assert.notEqual(newEmbedToken().token, token);
  assert.equal(sameTokenHash(hash, hash), true);
  assert.equal(sameTokenHash(hash, embedTokenHash(`${token}x`)), false);
  assert.equal(sameTokenHash(hash, "abc"), false);
  for (const bad of ["", "lhw_short", `lhx_${"a".repeat(43)}`, `lhw_${"a".repeat(42)}!`, 42, null]) {
    assert.equal(isEmbedToken(bad), false);
  }
  assert.equal(embedUrl("https://hub.example/", token), `https://hub.example/embed/${token}`);
});

test("document headers allow framing only by the configured origins and never leak or index", () => {
  const document = embedHeaders({ kind: "document", nonce: "n0nce", origins: ["https://intranet.example"] });
  assert.match(document["content-security-policy"]!, /frame-ancestors https:\/\/intranet\.example(;|$)/);
  assert.match(document["content-security-policy"]!, /script-src 'nonce-n0nce'/);
  assert.match(document["content-security-policy"]!, /default-src 'none'/);
  assert.match(document["content-security-policy"]!, /connect-src 'self'/);
  assert.equal(document["x-frame-options"], undefined);
  assert.equal(document["referrer-policy"], "no-referrer");
  assert.equal(document["x-robots-tag"], "noindex, nofollow, noarchive");
  assert.equal(document["cache-control"], "private, max-age=15");
  assert.equal(document["x-content-type-options"], "nosniff");
  const unconfigured = embedHeaders({ kind: "document", nonce: "n", origins: [] });
  assert.match(unconfigured["content-security-policy"]!, /frame-ancestors 'none'/);
  const missing = embedHeaders({ kind: "missing" });
  assert.equal(missing["x-frame-options"], "DENY");
  assert.equal(missing["cache-control"], "no-store");
  assert.equal(embedHeaders({ kind: "preview", nonce: "n" })["x-frame-options"], "SAMEORIGIN");
  assert.match(embedHeaders({ kind: "preview", nonce: "n" })["content-security-policy"]!, /frame-ancestors 'self'/);
  assert.equal(embedHeaders({ kind: "data" })["content-type"], "application/json; charset=utf-8");
  assert.equal(embedHeaders({ kind: "limited", retryAfter: 60 })["retry-after"], "60");
});

test("period windows count UTC days and series cover the period", () => {
  const now = new Date("2026-12-09T10:00:00Z");
  assert.deepEqual(periodWindow("today", now), {
    from: "2026-12-09",
    to: "2026-12-09",
    seriesFrom: "2026-12-03",
    days: ["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"],
  });
  assert.equal(periodWindow("month", now).from, "2026-12-01");
  assert.equal(periodWindow("month", now).days.length, 9);
  assert.equal(periodWindow("30d", now).from, "2026-11-10");
  assert.equal(periodWindow("month", new Date("2026-12-01T00:00:00Z")).days.length, 2);
  const window = periodWindow("7d", now);
  const rows = [
    { day: "2026-12-09", requests: 10, errors: 2, cost: 1.25, tokens: 100 },
    { day: "2026-12-05", requests: 30, errors: 0, cost: 0.75, tokens: 300 },
    { day: "2026-11-01", requests: 99, errors: 99, cost: 99, tokens: 99 },
  ];
  assert.deepEqual(seriesValues("spend", rows, window), { value: 2, series: [0, 0, 0.75, 0, 0, 0, 1.25] });
  assert.equal(seriesValues("requests", rows, window).value, 40);
  assert.equal(seriesValues("tokens", rows, window).value, 400);
  assert.equal(seriesValues("error_rate", rows, window).value, 0.05);
  assert.equal(seriesValues("error_rate", [], window).value, 0);
});

test("sparklines, meter tones, and locales are computed on the server", () => {
  assert.equal(sparkPaths([1]), null);
  assert.deepEqual(sparkPaths([0, 2, 1]), { line: "M0,30L50,2L100,16", area: "M0,30L50,2L100,16L100,32L0,32Z" });
  assert.deepEqual(sparkPaths([0, 0]), { line: "M0,30L100,30", area: "M0,30L100,30L100,32L0,32Z" });
  assert.equal(meterTone("company_budget", 0.5), "accent");
  assert.equal(meterTone("company_budget", 0.85), "warning");
  assert.equal(meterTone("subscription_usage", 1), "danger");
  assert.equal(meterTone("providers_online", 0.1), "accent");
  assert.equal(acceptedLocale("de-CH,de;q=0.9,en;q=0.8"), "de");
  assert.equal(acceptedLocale("fr-FR,fr;q=0.9,de;q=0.5,en;q=0.7"), "en");
  assert.equal(acceptedLocale("de;q=0,en"), "en");
  assert.equal(acceptedLocale(null), "en");
});

test("the document escapes every user value and carries the runtime only under the nonce", () => {
  assert.equal(escapeHtml(`<b a="1">'&`), "&lt;b a=&quot;1&quot;&gt;&#39;&amp;");
  assert.equal(scriptJson({ text: "</script><x>\u2028&" }), '{"text":"\\u003c/script\\u003e\\u003cx\\u003e\\u2028\\u0026"}');
  const html = embedDocument({
    config: { ...CONFIG, title: "</title><script>alert(1)</script>", transparent: true, size: "large" },
    view: {
      state: "ok",
      label: "</title><script>alert(1)</script>",
      value: 12.5,
      text: "$12.50",
      hint: "This month",
      meter: null,
      tone: "accent",
      spark: { line: "M0,30L100,2", area: "M0,30L100,2L100,32L0,32Z" },
    },
    locale: "en",
    nonce: "abc123",
    dataUrl: "/embed/lhw_x/data",
    pollMs: 30_000,
    gone: "gone",
  });
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.equal(html.includes("&lt;/title&gt;&lt;script&gt;"), true);
  assert.equal((html.match(/<script/g) ?? []).length, 1);
  assert.equal(html.includes('<script nonce="abc123">'), true);
  assert.equal(html.includes('<style nonce="abc123">'), true);
  assert.equal(html.includes("data-transparent"), true);
  assert.equal(html.includes('data-size="large"'), true);
  assert.equal(html.includes("style="), false);
  assert.equal(html.includes(embedRuntime.name), true);
});

test("the runtime is a self-contained function that can be serialized", () => {
  const source = embedRuntime.toString();
  assert.doesNotThrow(() => new Function(`return (${source});`));
  assert.equal(/\bimport\b|\brequire\(/.test(source), false);
});

test("the widget counts with the console's spring and holds the final decimals", () => {
  const money = embedMotion("de", "money", 1234.5);
  assert.deepEqual(money.spring, COUNT_SPRING);
  assert.equal(money.frame.minimumFractionDigits, 2);
  assert.equal(money.frame.maximumFractionDigits, 2);
  assert.equal(money.step, 0.01);
  assert.equal(new Intl.NumberFormat("de", money.frame).format(617.25), "617,25\u00a0$");
  const percent = embedMotion("en", "percent", 0.425);
  assert.equal(percent.frame.maximumFractionDigits, 1);
  assert.ok(Math.abs(percent.step - 0.001) < 1e-12);
  assert.equal(embedMotion("en", "integer", 42).step, 1);
});
