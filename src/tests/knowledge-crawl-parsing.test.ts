import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "bun:test";
import { classifyContent, pageContent, pageDocument, robotsHeader } from "@/lib/rag/crawl/content";
import { MAX_PATTERN_LENGTH, compilePattern, patternVerdict, urlFilter } from "@/lib/rag/crawl/patterns";
import { parseRobots, robotsAllows } from "@/lib/rag/crawl/robots";
import { MAX_SITEMAP_ENTRIES, parseSitemap } from "@/lib/rag/crawl/sitemap";
import { documentFilename, inHostScope, normalizeUrl, withScheme } from "@/lib/rag/crawl/urls";
import { crawlConfigSchema, crawlPatternSchema } from "@/schemas/knowledge-crawl";

const bytes = (text: string) => new Uint8Array(Buffer.from(text, "utf8"));

test("robots.txt picks the own user-agent group over the wildcard and merges repeated groups", () => {
  const policy = parseRobots(`
# comment
User-agent: *
Disallow: /

User-Agent: SomeBot
User-agent: LLMHubBot/2.0
Disallow: /private
Allow: /private/open
Crawl-delay: 2.5

user-agent: llmhubbot
disallow: /drafts # trailing comment
Sitemap: https://example.com/sitemap.xml
`);
  assert.equal(robotsAllows(policy, "https://example.com/docs"), true);
  assert.equal(robotsAllows(policy, "https://example.com/private/x"), false);
  assert.equal(robotsAllows(policy, "https://example.com/private/open/page"), true);
  assert.equal(robotsAllows(policy, "https://example.com/drafts/1"), false);
  assert.equal(policy.crawlDelayMs, 2500);
  assert.deepEqual(policy.sitemaps, ["https://example.com/sitemap.xml"]);
  const others = parseRobots("User-agent: *\nDisallow: /\n");
  assert.equal(robotsAllows(others, "https://example.com/a"), false);
  assert.equal(robotsAllows(others, "https://example.com/robots.txt"), true);
});

test("robots.txt uses the longest match, prefers allow on ties, and supports * and $", () => {
  const policy = parseRobots(`User-agent: *
Disallow: /*.pdf$
Disallow: /search
Allow: /search/help
Disallow: /a
Allow: /a
Disallow: /*?session=
Allow: /%7Euser/
Disallow: /~user/secret
`);
  assert.equal(robotsAllows(policy, "https://e.com/files/report.pdf"), false);
  assert.equal(robotsAllows(policy, "https://e.com/files/report.pdf?x=1"), true);
  assert.equal(robotsAllows(policy, "https://e.com/search?q=1"), false);
  assert.equal(robotsAllows(policy, "https://e.com/search/help"), true);
  assert.equal(robotsAllows(policy, "https://e.com/a"), true);
  assert.equal(robotsAllows(policy, "https://e.com/page?session=abc"), false);
  assert.equal(robotsAllows(policy, "https://e.com/~user/page"), true);
  assert.equal(robotsAllows(policy, "https://e.com/~user/secret"), false);
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow:\n"), "https://e.com/x"), true);
  assert.equal(parseRobots("User-agent: *\nCrawl-delay: 600\n").crawlDelayMs, 60_000);
});

test("sitemaps parse url sets, indexes, gzip, CDATA, plain text, and refuse HTML", () => {
  const urlset = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/a?x=1&amp;y=2</loc><lastmod>2026-01-01</lastmod></url>
  <url><loc> <![CDATA[https://example.com/b]]> </loc></url>
</urlset>`;
  assert.deepEqual(parseSitemap(bytes(urlset)), { kind: "urls", urls: ["https://example.com/a?x=1&y=2", "https://example.com/b"] });
  const index = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://example.com/s1.xml.gz</loc></sitemap></sitemapindex>`;
  assert.deepEqual(parseSitemap(bytes(index)), { kind: "index", urls: ["https://example.com/s1.xml.gz"] });
  assert.deepEqual(parseSitemap(new Uint8Array(gzipSync(urlset))), parseSitemap(bytes(urlset)));
  assert.deepEqual(parseSitemap(bytes("https://example.com/1\nhttps://example.com/2\n")), {
    kind: "urls",
    urls: ["https://example.com/1", "https://example.com/2"],
  });
  assert.equal(parseSitemap(bytes("<!doctype html><html><body>hi</body></html>")), null);
  assert.equal(parseSitemap(bytes("not a sitemap\nhttps://example.com")), null);
  assert.throws(() => parseSitemap(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01])), /CRAWL_SITEMAP_INVALID/);
  const many = `<urlset>${Array.from({ length: MAX_SITEMAP_ENTRIES + 5 }, (_, i) => `<url><loc>https://e.com/${i}</loc></url>`).join("")}</urlset>`;
  assert.equal(parseSitemap(bytes(many))?.urls.length, MAX_SITEMAP_ENTRIES);
});

test("URL normalization strips fragments, default ports, and tracking parameters but keeps the path as served", () => {
  assert.equal(normalizeUrl("HTTPS://Example.COM:443/Docs/?utm_source=x&b=2&fbclid=y#part"), "https://example.com/Docs/?b=2");
  assert.equal(normalizeUrl("http://example.com:80"), "http://example.com/");
  assert.equal(normalizeUrl("https://example.com/a?utm_medium=1"), "https://example.com/a");
  assert.equal(normalizeUrl("https://example.com/a?q"), "https://example.com/a?q");
  assert.equal(normalizeUrl("../b", "https://example.com/x/y/z"), "https://example.com/x/b");
  assert.equal(normalizeUrl("https://user:pw@example.com/"), null);
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
  assert.equal(normalizeUrl(`https://example.com/${"a".repeat(2100)}`), null);
  assert.equal(withScheme("example.com/docs"), "https://example.com/docs");
  assert.equal(withScheme("http://example.com"), "http://example.com");
});

test("host scope treats www as the same site and subdomains only when enabled", () => {
  assert.equal(inHostScope("https://example.com/", "https://www.example.com/a", false), true);
  assert.equal(inHostScope("https://www.example.com/", "http://example.com/a", false), true);
  assert.equal(inHostScope("https://example.com/", "https://docs.example.com/a", false), false);
  assert.equal(inHostScope("https://example.com/", "https://docs.example.com/a", true), true);
  assert.equal(inHostScope("https://example.com/", "https://badexample.com/a", true), false);
  assert.equal(inHostScope("https://example.com/", "https://example.com:8443/a", false), false);
  assert.equal(documentFilename("https://example.com/docs/Intro%20Page.html", "md"), "Intro-Page.md");
  assert.equal(documentFilename("https://www.example.com/", "md"), "example.com.md");
});

test("glob patterns match the full URL, or the path and query when they start with a slash", () => {
  const glob = (value: string) => compilePattern({ type: "glob", value });
  assert.equal(glob("*/blog/*")("https://example.com/blog/post"), true);
  assert.equal(glob("*/blog/*")("https://example.com/news/post"), false);
  assert.equal(glob("/blog/*")("https://example.com/blog/x?page=2"), true);
  assert.equal(glob("/blog/*")("https://example.com/de/blog/x"), false);
  assert.equal(glob("https://example.com/docs/v?/*")("https://example.com/docs/v2/a"), true);
  assert.equal(glob("*.pdf")("https://example.com/a.pdf"), true);
  assert.equal(glob("*.pdf")("https://example.com/a.pdf?download=1"), false);
  assert.equal(glob("*\\*literal")("https://example.com/*literal"), true);
  const started = performance.now();
  assert.equal(glob(`${"*a".repeat(40)}b`)("a".repeat(1999)), false);
  assert.ok(performance.now() - started < 500);
});

test("regex patterns run on a linear-time engine so catastrophic patterns stay fast", () => {
  const regex = (value: string) => compilePattern({ type: "regex", value });
  assert.equal(regex("^https://example\\.com/blog/\\d{4}/")("https://example.com/blog/2024/post"), true);
  assert.equal(regex("^https://example\\.com/blog/\\d{4}/")("https://example.com/blog/24/post"), false);
  assert.equal(regex("(?:docs|guide)s?/[a-z-]+$")("https://e.com/guides/getting-started"), true);
  assert.equal(regex("[^/]+\\.(?:pdf|docx)$")("https://e.com/files/a.docx"), true);
  assert.equal(regex("\\bapi\\b")("https://e.com/api/v1"), true);
  assert.equal(regex("\\bapi\\b")("https://e.com/rapid/v1"), false);
  const hostile = `https://e.com/${"a".repeat(1980)}!`;
  for (const value of ["(a+)+$", "(a|aa)+$", "(.*a){20}$", "(a*)*b", "(x+x+)+y", "^(([a-z])+.)+[A-Z]([a-z])+$"]) {
    const matcher = regex(value);
    const started = performance.now();
    matcher(hostile);
    assert.ok(performance.now() - started < 1000, `${value} took too long`);
  }
});

test("regex validation rejects lookaround, backreferences, bad syntax, and oversized programs", () => {
  const verdict = (value: string) => patternVerdict({ type: "regex", value });
  assert.deepEqual(verdict("(?=a)b"), { ok: false, error: "unsupported" });
  assert.deepEqual(verdict("(?<!a)b"), { ok: false, error: "unsupported" });
  assert.deepEqual(verdict("(a)\\1"), { ok: false, error: "unsupported" });
  assert.deepEqual(verdict("\\k<x>"), { ok: false, error: "unsupported" });
  assert.deepEqual(verdict("a**"), { ok: false, error: "syntax" });
  assert.deepEqual(verdict("(abc"), { ok: false, error: "syntax" });
  assert.deepEqual(verdict("[z-a]"), { ok: false, error: "syntax" });
  assert.deepEqual(verdict("\\q"), { ok: false, error: "syntax" });
  assert.deepEqual(verdict("((a{50}){50}){50}"), { ok: false, error: "too_complex" });
  assert.deepEqual(verdict("a".repeat(MAX_PATTERN_LENGTH + 1)), { ok: false, error: "too_long" });
  assert.deepEqual(verdict("  "), { ok: false, error: "empty" });
  assert.deepEqual(verdict("(?<year>\\d{4})-\\d\\d"), { ok: true });
  assert.equal(crawlPatternSchema.safeParse({ type: "regex", value: "(?=x)" }).success, false);
  assert.equal(crawlPatternSchema.safeParse({ type: "glob", value: "/docs/*" }).success, true);
});

test("exclude patterns win over include patterns", () => {
  const filter = urlFilter(
    [{ type: "glob", value: "/docs/*" }],
    [{ type: "regex", value: "/docs/internal/" }],
  );
  assert.equal(filter("https://e.com/docs/a"), "included");
  assert.equal(filter("https://e.com/docs/internal/a"), "excluded");
  assert.equal(filter("https://e.com/blog/a"), "not_included");
  assert.equal(urlFilter([], [])("https://e.com/x"), "included");
  assert.equal(urlFilter([], [])(`https://e.com/${"x".repeat(2100)}`), "invalid");
});

test("crawl config validation enforces limits and normalizes the address", () => {
  const ok = crawlConfigSchema.parse({ mode: "site", url: "example.com/docs#top" });
  assert.equal(ok.url, "https://example.com/docs");
  assert.equal(ok.maxUrls, 100);
  assert.equal(ok.respectRobots, true);
  assert.equal(crawlConfigSchema.safeParse({ mode: "site", url: "https://e.com", maxUrls: 10_001 }).success, false);
  assert.equal(crawlConfigSchema.safeParse({ mode: "site", url: "ftp://e.com" }).success, false);
  const many = Array.from({ length: 21 }, () => ({ type: "glob", value: "/a/*" }));
  assert.equal(crawlConfigSchema.safeParse({ mode: "site", url: "https://e.com", include: many }).success, false);
});

test("HTML pages become a Markdown document of the main content with metadata", () => {
  const html = `<!doctype html><html><head><title>Getting started &amp; more</title>
<base href="https://example.com/docs/">
<link rel="canonical" href="https://example.com/docs/start">
<meta name="robots" content="index, nofollow">
<script>var x = "<a href='/hidden'>";</script><style>.a{}</style></head>
<body><header><a href="/">Home</a><nav><a href="/about">About</a></nav></header>
<main><h1>Getting started</h1><p>Install the   <strong>CLI</strong> first.</p>
<ul><li>Step one</li><li>Step two</li></ul>
<pre>npm  install
  llmhub</pre>
<div hidden>secret hidden</div>
<p class="visually-hidden">kept text</p>
<a href="next">Next page</a> <a rel="nofollow" href="/login">Login</a></main>
<footer>Copyright 2026</footer></body></html>`;
  const page = pageContent(html, { url: "https://example.com/docs/start", requested: "https://example.com/docs/start", redirected: false });
  assert.equal(page.title, "Getting started & more");
  assert.equal(page.canonical, "https://example.com/docs/start");
  assert.equal(page.nofollow, true);
  assert.equal(page.noindex, false);
  assert.deepEqual(page.links, ["https://example.com/", "https://example.com/about", "https://example.com/docs/next"]);
  assert.equal(page.markdown.includes("# Getting started"), true);
  assert.equal(page.markdown.includes("Install the CLI first."), true);
  assert.equal(page.markdown.includes("- Step one\n- Step two"), true);
  assert.equal(page.markdown.includes("```\nnpm  install\n  llmhub\n```"), true);
  assert.equal(page.markdown.includes("kept text"), true);
  for (const absent of ["Home", "About", "Copyright", "secret hidden", "var x"]) assert.equal(page.markdown.includes(absent), false, absent);
  assert.equal(pageDocument(page, "start").startsWith("# Getting started & more\n\n"), true);
});

test("login walls, soft 404 pages, robots headers, and content types are recognized", () => {
  const wall = pageContent(
    `<html><head><title>Sign in</title></head><body><form><input type="password" name="pw"></form></body></html>`,
    { url: "https://example.com/login", requested: "https://example.com/members", redirected: true },
  );
  assert.equal(wall.loginWall, true);
  const missing = pageContent(`<html><head><title>Page not found</title></head><body><h1>404</h1><p>Sorry.</p></body></html>`, {
    url: "https://example.com/x",
    requested: "https://example.com/x",
    redirected: false,
  });
  assert.equal(missing.soft404, true);
  assert.deepEqual(robotsHeader(new Headers({ "x-robots-tag": "noindex" })), { noindex: true, nofollow: false });
  assert.deepEqual(robotsHeader(new Headers({ "x-robots-tag": "otherbot: none" })), { noindex: false, nofollow: false });
  assert.deepEqual(robotsHeader(new Headers({ "x-robots-tag": "llmhubbot: none" })), { noindex: true, nofollow: true });
  assert.deepEqual(classifyContent("text/html; charset=utf-8", "", bytes("<p>x</p>")), { kind: "html" });
  assert.deepEqual(classifyContent("application/pdf", "", bytes("%PDF-1.7")), { kind: "document", extension: "pdf", media: "application/pdf" });
  assert.deepEqual(classifyContent("application/pdf", "", bytes("<html>")), { kind: "unsupported" });
  assert.equal(classifyContent("application/octet-stream", "docx", bytes("PK\u0003\u0004")).kind, "document");
  assert.deepEqual(classifyContent("text/plain", "md", bytes("# T")), { kind: "text", extension: "md", media: "text/markdown" });
  assert.deepEqual(classifyContent("image/png", "png", bytes("x")), { kind: "unsupported" });
});
