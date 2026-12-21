import { loginWall } from "@/lib/mcp/docs-crawl";
import { decodeEntities } from "@/lib/mcp/docs-source";
import { normalizeUrl } from "@/lib/rag/crawl/urls";
import type { CrawlPage } from "@/types/knowledge-crawl";

type HtmlToken =
  | { kind: "text"; text: string }
  | { kind: "open"; name: string; attributes: string; selfClosing: boolean }
  | { kind: "close"; name: string };

type Region = { name: string; depth: number };

const MAX_TITLE = 200;
const MAX_LINKS = 5_000;
const SOFT_404_TEXT = 2_000;
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noscript"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const SKIPPED = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "iframe",
  "frame",
  "object",
  "canvas",
  "head",
  "nav",
  "aside",
  "form",
  "dialog",
  "button",
  "select",
  "textarea",
  "title",
  "xmp",
]);
const CHROME = new Set(["header", "footer"]);
const CONTENT = new Set(["main", "article"]);
const SKIPPED_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "menu", "menubar", "dialog"]);
const BLOCKS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "figure",
  "figcaption",
  "blockquote",
  "address",
  "details",
  "summary",
  "fieldset",
  "header",
  "footer",
  "hr",
]);
const ATTRIBUTE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const NOT_FOUND = /\b(?:404|not found|page not found|nicht gefunden|seite nicht gefunden|introuvable|no encontrada)\b/i;
const ROBOTS_META = new Set(["robots", "llmhubbot"]);

function tokenize(html: string): HtmlToken[] {
  const lower = html.toLowerCase();
  const tokens: HtmlToken[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) {
      tokens.push({ kind: "text", text: html.slice(at) });
      break;
    }
    if (open > at) tokens.push({ kind: "text", text: html.slice(at, open) });
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const close = html.indexOf(">", open);
    if (close < 0) break;
    const tag = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(open, Math.min(close + 1, open + 64)));
    if (!tag) {
      if (html[open + 1] === "!" || html[open + 1] === "?") at = close + 1;
      else {
        tokens.push({ kind: "text", text: "<" });
        at = open + 1;
      }
      continue;
    }
    const name = tag[2]!.toLowerCase();
    if (tag[1] === "/") {
      tokens.push({ kind: "close", name });
      at = close + 1;
      continue;
    }
    const raw = html.slice(open + tag[0].length, close);
    const selfClosing = raw.trimEnd().endsWith("/") || VOID.has(name);
    tokens.push({ kind: "open", name, attributes: raw, selfClosing });
    at = close + 1;
    if (RAW_TEXT.has(name) && !selfClosing) {
      const end = lower.indexOf(`</${name}`, at);
      const stop = end < 0 ? html.length : end;
      tokens.push({ kind: "text", text: html.slice(at, stop) });
      if (end >= 0) {
        const after = html.indexOf(">", end);
        tokens.push({ kind: "close", name });
        at = after < 0 ? html.length : after + 1;
      } else at = html.length;
    }
  }
  return tokens;
}

function attributesOf(raw: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of raw.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    if (!found.has(name)) found.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? "").trim());
  }
  return found;
}

function words(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
}

function cleanTitle(raw: string): string {
  return decodeEntities(raw).replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
}

function roleOf(token: Extract<HtmlToken, { kind: "open" }>): string {
  if (!token.attributes.includes("role")) return "";
  return (attributesOf(token.attributes).get("role") ?? "").toLowerCase();
}

function opensRegion(token: Extract<HtmlToken, { kind: "open" }>, mode: "main" | "article" | "body"): boolean {
  if (mode === "main") return token.name === "main" || roleOf(token) === "main";
  if (mode === "article") return token.name === "article";
  return token.name === "body";
}

function regionMode(tokens: HtmlToken[]): "main" | "article" | "body" {
  const opens = tokens.filter((token): token is Extract<HtmlToken, { kind: "open" }> => token.kind === "open");
  if (opens.some((token) => opensRegion(token, "main"))) return "main";
  if (opens.some((token) => token.name === "article")) return "article";
  if (opens.some((token) => token.name === "body")) return "body";
  return "body";
}

function hiddenElement(token: Extract<HtmlToken, { kind: "open" }>): boolean {
  if (!token.attributes.includes("hidden")) return false;
  const attributes = attributesOf(token.attributes);
  if (attributes.get("aria-hidden") === "true") return true;
  return attributes.has("hidden") && attributes.get("hidden") !== "until-found";
}

function skipsElement(token: Extract<HtmlToken, { kind: "open" }>, inContent: boolean): boolean {
  if (SKIPPED.has(token.name)) return true;
  if (CHROME.has(token.name) && !inContent) return true;
  if (SKIPPED_ROLES.has(roleOf(token))) return true;
  return hiddenElement(token);
}

function markdownOf(tokens: HtmlToken[]): string {
  const mode = regionMode(tokens);
  const hasBody = tokens.some((token) => token.kind === "open" && token.name === "body");
  let out = "";
  let region: Region | null = mode === "body" && !hasBody ? { name: "", depth: 1 } : null;
  let skip: Region | null = null;
  let content = 0;
  let pre = 0;
  for (const token of tokens) {
    if (skip) {
      if (token.kind === "open" && token.name === skip.name && !token.selfClosing) skip.depth += 1;
      if (token.kind === "close" && token.name === skip.name && (skip.depth -= 1) === 0) skip = null;
      continue;
    }
    if (!region) {
      if (token.kind === "open" && !token.selfClosing && opensRegion(token, mode)) region = { name: token.name, depth: 1 };
      else continue;
    } else if (region.name && token.kind === "open" && token.name === region.name && !token.selfClosing) region.depth += 1;
    else if (region.name && token.kind === "close" && token.name === region.name && (region.depth -= 1) === 0) {
      region = null;
      out += "\n\n";
      continue;
    }
    if (token.kind === "text") {
      const text = decodeEntities(token.text);
      out += pre ? text : text.replace(/\s+/g, " ");
      continue;
    }
    const { name } = token;
    if (token.kind === "open") {
      if (skipsElement(token, content > 0)) {
        if (!token.selfClosing) skip = { name, depth: 1 };
        continue;
      }
      if (CONTENT.has(name)) content += 1;
      const heading = /^h([1-6])$/.exec(name);
      if (heading) out += `\n\n${"#".repeat(Number(heading[1]))} `;
      else if (name === "li") out += "\n- ";
      else if (name === "br") out += "\n";
      else if (name === "tr") out += "\n";
      else if (name === "pre") {
        pre += 1;
        out += "\n\n```\n";
      } else if (BLOCKS.has(name)) out += "\n\n";
      continue;
    }
    if (CONTENT.has(name)) content = Math.max(0, content - 1);
    if (/^h[1-6]$/.test(name)) out += "\n\n";
    else if (name === "td" || name === "th") out += " | ";
    else if (name === "pre" && pre > 0) {
      pre -= 1;
      out += "\n```\n\n";
    } else if (name === "tr") out += "\n";
    else if (BLOCKS.has(name)) out += "\n\n";
  }
  return tidy(out);
}

function tidy(text: string): string {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "```") fenced = !fenced;
    if (fenced && raw.trim() !== "```") {
      lines.push(raw.replace(/\s+$/, ""));
      continue;
    }
    const line = raw.replace(/[ \t\f\v\r\u00a0]+/g, " ").trim();
    if (/^(?:-|#{1,6})$/.test(line)) continue;
    lines.push(line.replace(/^\|\s*|\s*\|$/g, "").trim() || "");
  }
  return lines
    .join("\n")
    .replace(/```\n+```\n?/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function pageContent(html: string, page: { url: string; requested: string; redirected: boolean }): CrawlPage {
  const tokens = tokenize(html);
  let base = page.url;
  let canonical: string | null = null;
  let title = "";
  let ogTitle = "";
  let firstHeading = "";
  let noindex = false;
  let nofollow = false;
  const links: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "open") continue;
    if (token.name === "title" && !title) {
      const next = tokens[index + 1];
      if (next?.kind === "text") title = cleanTitle(next.text);
      continue;
    }
    if (/^h1$/.test(token.name) && !firstHeading) {
      let text = "";
      for (let at = index + 1; at < tokens.length && at < index + 40; at += 1) {
        const inner = tokens[at]!;
        if (inner.kind === "close" && inner.name === "h1") break;
        if (inner.kind === "text") text += inner.text;
      }
      firstHeading = cleanTitle(text);
      continue;
    }
    if (token.name !== "a" && token.name !== "area" && token.name !== "base" && token.name !== "link" && token.name !== "meta") continue;
    const attributes = attributesOf(token.attributes);
    if (token.name === "base") {
      const href = attributes.get("href");
      const resolved = href ? normalizeUrl(href, page.url) : null;
      if (resolved && base === page.url) base = resolved;
      continue;
    }
    if (token.name === "meta") {
      const name = (attributes.get("name") ?? "").toLowerCase();
      if (ROBOTS_META.has(name)) {
        const directives = words(attributes.get("content") ?? "");
        if (directives.includes("noindex") || directives.includes("none")) noindex = true;
        if (directives.includes("nofollow") || directives.includes("none")) nofollow = true;
      }
      if ((attributes.get("property") ?? "").toLowerCase() === "og:title" && !ogTitle) ogTitle = cleanTitle(attributes.get("content") ?? "");
      continue;
    }
    const rel = words(attributes.get("rel") ?? "");
    const href = attributes.get("href") ?? "";
    if (!href) continue;
    if (token.name === "link") {
      if (rel.includes("canonical") && canonical === null) canonical = normalizeUrl(href, base);
      continue;
    }
    if (rel.includes("nofollow") || links.length >= MAX_LINKS) continue;
    const resolved = normalizeUrl(href, base);
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      links.push(resolved);
    }
  }
  const markdown = markdownOf(tokens);
  const finalTitle = title || ogTitle || firstHeading;
  const text = markdown
    .replace(/[#`|*-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const wall = loginWall(html, text, { url: new URL(page.url), requested: new URL(page.requested), redirected: page.redirected });
  const soft404 = text.length < SOFT_404_TEXT && (NOT_FOUND.test(title) || NOT_FOUND.test(firstHeading));
  return { title: finalTitle, markdown, links, canonical, noindex, nofollow, loginWall: wall, soft404 };
}

export function pageDocument(page: CrawlPage, fallbackTitle: string): string {
  const title = page.title || fallbackTitle;
  const body = page.markdown.startsWith(`# ${title}`) ? page.markdown : `# ${title}\n\n${page.markdown}`;
  return `${body.trim()}\n`;
}

const DOCUMENT_TYPES: Record<string, { media: string; magic: number[] }> = {
  pdf: { media: "application/pdf", magic: [0x25, 0x50, 0x44, 0x46] },
  docx: { media: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", magic: [0x50, 0x4b] },
  pptx: { media: "application/vnd.openxmlformats-officedocument.presentationml.presentation", magic: [0x50, 0x4b] },
  xlsx: { media: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: [0x50, 0x4b] },
};
const TEXT_EXTENSIONS: Record<string, string> = { txt: "text/plain", md: "text/markdown", markdown: "text/markdown" };
const GENERIC_MEDIA = new Set(["", "application/octet-stream", "binary/octet-stream", "application/download", "application/x-download"]);
const HTML_START = /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i;

export const DOCUMENT_EXTENSIONS = new Set([...Object.keys(DOCUMENT_TYPES), ...Object.keys(TEXT_EXTENSIONS)]);

export type ContentClass =
  | { kind: "html" }
  | { kind: "text"; extension: "txt" | "md"; media: string }
  | { kind: "document"; extension: string; media: string }
  | { kind: "unsupported" };

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  return magic.every((value, index) => bytes[index] === value);
}

export function classifyContent(contentType: string, extension: string, bytes: Uint8Array): ContentClass {
  const media = contentType.split(";")[0]!.trim().toLowerCase();
  if (media === "text/html" || media === "application/xhtml+xml") return { kind: "html" };
  for (const [ext, type] of Object.entries(DOCUMENT_TYPES)) {
    const named = media === type.media || (GENERIC_MEDIA.has(media) && extension === ext);
    if (named) return startsWith(bytes, type.magic) ? { kind: "document", extension: ext, media: type.media } : { kind: "unsupported" };
  }
  if (media === "text/markdown" || media === "text/x-markdown") return { kind: "text", extension: "md", media: "text/markdown" };
  if (media === "text/plain" || (GENERIC_MEDIA.has(media) && extension in TEXT_EXTENSIONS)) {
    const sample = Buffer.from(bytes.subarray(0, 1024)).toString("utf8");
    if (sample.includes("\u0000")) return { kind: "unsupported" };
    if (HTML_START.test(sample)) return { kind: "html" };
    const markdown = extension === "md" || extension === "markdown";
    return markdown ? { kind: "text", extension: "md", media: "text/markdown" } : { kind: "text", extension: "txt", media: "text/plain" };
  }
  if (!media && HTML_START.test(Buffer.from(bytes.subarray(0, 1024)).toString("utf8"))) return { kind: "html" };
  return { kind: "unsupported" };
}

export function textTitle(text: string, fallback: string): string {
  const heading = /^\s*#\s+(.+)$/m.exec(text.slice(0, 4000))?.[1] ?? "";
  return cleanTitle(heading) || fallback;
}

export function robotsHeader(headers: Headers): { noindex: boolean; nofollow: boolean } {
  const directives =
    headers
      .get("x-robots-tag")
      ?.split(",")
      .map((part) => part.trim().toLowerCase())
      .filter((part) => !part.includes(":") || part.startsWith("llmhubbot:"))
      .map((part) => part.replace(/^llmhubbot:\s*/, "")) ?? [];
  return {
    noindex: directives.includes("noindex") || directives.includes("none"),
    nofollow: directives.includes("nofollow") || directives.includes("none"),
  };
}
