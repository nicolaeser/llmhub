import { decodeEntities } from "@/lib/mcp/docs-source";
import type {
  McpDocsEndpointHint,
  McpDocsHintSource,
  McpDocsHtml,
  McpDocsParamHint,
  McpDocsParamLocation,
  McpDocsSection,
} from "@/types/mcp-docs";

type Open = { kind: "open"; name: string; attributes: Map<string, string>; selfClosing: boolean; at: number };
type Token = { kind: "text"; text: string } | Open | { kind: "close"; name: string };

type Frame = { name: string; nav: boolean };

type TableState = { rows: string[][]; row: string[] | null; cellStart: number; heading: boolean[]; caption: string };

type ListState = { ordered: boolean; count: number };

const MAX_TITLE = 200;
const MAX_LINKS = 10_000;
const MAX_HINTS = 2_000;
const MAX_PARAMS = 100;
const JS_SHELL_TEXT = 250;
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
  "input",
]);
const SKIPPED_ROLES = new Set(["navigation", "contentinfo", "complementary", "search", "menu", "menubar", "dialog", "alertdialog"]);
const NAV_ROLES = new Set(["navigation", "menu", "menubar", "tree"]);
const BLOCKS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "ul",
  "ol",
  "dl",
  "figure",
  "figcaption",
  "blockquote",
  "address",
  "details",
  "fieldset",
  "header",
  "footer",
  "center",
  "table",
]);
const CHROME_TOKENS = new Set([
  "navbar",
  "sidebar",
  "sidenav",
  "side-nav",
  "toc",
  "table-of-contents",
  "breadcrumb",
  "breadcrumbs",
  "site-header",
  "site-footer",
  "footer",
  "md-sidebar",
  "md-header",
  "md-footer",
  "md-tabs",
  "md-search",
  "theme-doc-sidebar-container",
  "theme-doc-toc-desktop",
  "theme-doc-toc-mobile",
  "theme-doc-footer",
  "theme-edit-this-page",
  "pagination-nav",
  "wy-nav-side",
  "wy-nav-top",
  "sphinxsidebar",
  "sphinxsidebarwrapper",
  "related",
  "rst-footer-buttons",
  "rst-versions",
  "toc-wrapper",
  "tocify",
  "skip-link",
  "skip-to-content",
  "edit-this-page",
  "page-feedback",
  "feedback",
  "announcement",
  "announcement-bar",
  "cookie",
  "cookies",
  "cookie-banner",
  "cookie-consent",
  "cookie-notice",
  "consent",
  "consent-banner",
  "gdpr",
  "onetrust",
  "headerlink",
  "hash-link",
  "anchorjs-link",
  "heading-anchor-icon",
  "header-anchor",
  "zola-anchor",
  "permalink",
  "copy-button",
  "clipboard",
  "rm-Sidebar",
  "rm-Header",
  "rm-Footer",
  "hub-sidebar",
  "reference-sidebar",
  "lang-selector",
  "search",
  "searchbox",
  "search-box",
  "docsearch",
  "version-switcher",
  "language-switcher",
  "menu-content",
]);
const CHROME_PREFIX = /^(?:cookie|consent|gdpr|onetrust|ot-sdk)/i;
const GENERIC_IDS = new Set([
  "content",
  "main",
  "main-content",
  "maincontent",
  "root",
  "app",
  "__next",
  "__nuxt",
  "___gatsby",
  "page",
  "wrapper",
  "container",
  "docs",
  "doc",
  "body",
  "article",
  "document",
  "top",
  "layout",
]);
const CONTENT_TOKENS = [
  "md-content",
  "theme-doc-markdown",
  "rst-content",
  "markdown-body",
  "markdown",
  "docs-content",
  "doc-content",
  "page-content",
  "main-content",
  "api-content",
  "documentation",
  "document",
  "body",
  "content",
];
const APP_ROOTS = new Set(["root", "app", "__next", "__nuxt", "___gatsby", "svelte", "q-app", "application"]);
const ATTRIBUTE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const LANGUAGE = /(?:^|\s)(?:language|lang|highlight|brush|sourceCode)-([A-Za-z0-9_+#.-]{1,30})(?:\s|$)/;
const SPEC_ATTRIBUTES = ["spec-url", "specurl", "apidescriptionurl", "data-url", "data-spec-url", "openapi-url", "spec"];
const METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";
const METHOD_PATH = new RegExp(`(?:^|[\\s\`"'(|*>:])(${METHODS})\\s+(https?:\\/\\/[^\\s\`"'|]+|\\/[^\\s\`"'|]*)`, "gi");
const GENERIC_SECTION =
  /^(?:http request|https? request|request|requests?|endpoint|url|route|definition|examples?|example request|usage|parameters|path parameters|query parameters|url parameters|body parameters|request body|headers?|responses?|returns|response body|curl|shell|code samples?|try it|sample request)$/i;
const LANGUAGE_NAME = /^[a-z][a-z0-9+#-]{0,14}$/;
const GENERIC_CLASSES = new Set([
  "highlight",
  "prism-code",
  "code",
  "sourcecode",
  "notranslate",
  "hljs",
  "codeblock",
  "code-block",
  "chroma",
  "src",
]);
const HTTP_LINE = new RegExp(`^\\s*(${METHODS})\\s+(\\S+)(?:\\s+HTTP\\/\\d(?:\\.\\d)?)?\\s*$`);
const HEADING = /^(#{1,6}) (.*?)(?: \{#([^}\s]+)\})?\s*$/;
const NAME_COLUMN =
  /^(?:name|names|parameter|parameters|param|params|field|fields|attribute|attributes|property|properties|argument|arguments|key|option|options)$/i;
const TYPE_COLUMN = /^(?:type|types|format|schema|data type|datatype|value)$/i;
const REQUIRED_COLUMN = /^(?:required|optional|mandatory|req\.?|required\?)$/i;
const DESCRIPTION_COLUMN = /desc|details|explanation|meaning|notes?|comment|summary|purpose/i;
const LOCATION_COLUMN = /^(?:in|location|where|param type|parameter type|kind|source)$/i;
const SOURCE_RANK: Record<McpDocsHintSource, number> = { heading: 5, http: 4, curl: 3, code: 2, text: 1 };

function attributesOf(raw: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of raw.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    if (!found.has(name)) found.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? "").trim());
  }
  return found;
}

function tokenize(html: string): Token[] {
  const lower = html.toLowerCase();
  const tokens: Token[] = [];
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
    const tag = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(open, Math.min(close + 1, open + 80)));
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
    tokens.push({ kind: "open", name, attributes: attributesOf(raw), selfClosing, at: tokens.length });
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

function classTokens(token: Open): string[] {
  return (token.attributes.get("class") ?? "").split(/\s+/).filter(Boolean);
}

function roleOf(token: Open): string {
  return (token.attributes.get("role") ?? "").toLowerCase();
}

function chromeElement(token: Open): boolean {
  const names = [...classTokens(token), token.attributes.get("id") ?? ""].filter(Boolean);
  return names.some((name) => CHROME_TOKENS.has(name) || CHROME_TOKENS.has(name.toLowerCase()) || CHROME_PREFIX.test(name));
}

function navElement(token: Open): boolean {
  if (token.name === "nav" || token.name === "aside" || NAV_ROLES.has(roleOf(token))) return true;
  return classTokens(token).some((name) => /(?:^|[-_])(?:sidebar|sidenav|nav|menu|toc|navigation)(?:$|[-_])/i.test(name));
}

function resolved(value: string, base: URL): URL | null {
  const text = value.trim();
  if (!text || /^(?:mailto|javascript|tel|data|sms|ftp|file|blob):/i.test(text) || !URL.canParse(text, base)) return null;
  const url = new URL(text, base);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  return url;
}

function cleanText(raw: string): string {
  return decodeEntities(raw).replace(/\s+/g, " ").trim();
}

export function slugOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()<>{}"'.,;:!?/\\|@#$%^&+=]+/g, " ")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 80);
}

function languageOf(token: Open): string {
  const direct = token.attributes.get("data-language") ?? token.attributes.get("data-lang") ?? token.attributes.get("lang") ?? "";
  if (direct && token.name !== "html") return direct.toLowerCase();
  const match = LANGUAGE.exec(` ${token.attributes.get("class") ?? ""} `);
  if (match) return match[1]!.toLowerCase();
  if (token.name !== "pre" && token.name !== "code") return "";
  const tokens = classTokens(token).map((name) => name.toLowerCase());
  if (!tokens.some((name) => GENERIC_CLASSES.has(name))) return "";
  return tokens.find((name) => !GENERIC_CLASSES.has(name) && LANGUAGE_NAME.test(name)) ?? "";
}

function regionStart(tokens: Token[]): { start: number; body: boolean } {
  const opens = tokens.filter((token): token is Open => token.kind === "open");
  const main = opens.find((token) => token.name === "main" || roleOf(token) === "main");
  if (main) return { start: main.at, body: false };
  const articles = opens.filter((token) => token.name === "article");
  if (articles.length === 1) return { start: articles[0]!.at, body: false };
  for (const name of CONTENT_TOKENS) {
    const found = opens.find((token) => !SKIPPED.has(token.name) && (classTokens(token).includes(name) || token.attributes.get("id") === name));
    if (found) return { start: found.at, body: false };
  }
  const body = opens.find((token) => token.name === "body");
  return { start: body ? body.at : -1, body: true };
}

class MarkdownWriter {
  out = "";
  private skip: { name: string; depth: number } | null = null;
  private pre: { start: number; language: string } | null = null;
  private heading: { level: number; start: number; anchor: string } | null = null;
  private term: number | null = null;
  private tables: TableState[] = [];
  private lists: ListState[] = [];
  private pendingId = "";
  private languageHint = "";
  private anchors = new Set<string>();

  constructor(private readonly bodyRegion: boolean) {}

  private uniqueAnchor(raw: string): string {
    let anchor = raw.replace(/[\s{}]+/g, "-").slice(0, 120);
    if (!anchor) return "";
    if (this.anchors.has(anchor)) {
      let index = 1;
      while (this.anchors.has(`${anchor}-${index}`)) index += 1;
      anchor = `${anchor}-${index}`;
    }
    this.anchors.add(anchor);
    return anchor;
  }

  private skips(token: Open): boolean {
    if (SKIPPED.has(token.name)) return true;
    if (this.bodyRegion && (token.name === "header" || token.name === "footer")) return true;
    if (token.name === "footer") return true;
    const role = roleOf(token);
    if (SKIPPED_ROLES.has(role) || (this.bodyRegion && role === "banner")) return true;
    if (token.attributes.get("aria-hidden") === "true" && role !== "tabpanel") return true;
    return chromeElement(token);
  }

  text(raw: string): void {
    if (this.skip) return;
    if (this.pre) {
      this.out += decodeEntities(raw);
      return;
    }
    const text = decodeEntities(raw).replace(/\s+/g, " ");
    if (text.trim() && !this.heading) this.pendingId = "";
    this.out += text;
  }

  open(token: Open): void {
    const id = token.attributes.get("id") ?? "";
    if (this.skip) {
      if (token.name === this.skip.name && !token.selfClosing) this.skip.depth += 1;
      return;
    }
    if (this.heading && id && !this.heading.anchor) this.heading.anchor = id;
    if (this.skips(token)) {
      if (!token.selfClosing) this.skip = { name: token.name, depth: 1 };
      return;
    }
    if (id && !GENERIC_IDS.has(id.toLowerCase()) && !/^h[1-6]$/.test(token.name)) this.pendingId = id;
    const language = languageOf(token);
    if (language && token.name !== "pre" && token.name !== "code") this.languageHint = language;
    const { name } = token;
    if (this.pre) {
      if (name === "br") this.out += "\n";
      if (name === "code" && !this.pre.language) this.pre.language = language;
      return;
    }
    const level = /^h([1-6])$/.exec(name);
    if (level) {
      this.out += "\n\n";
      this.heading = { level: Number(level[1]), start: this.out.length, anchor: id || this.pendingId };
      this.pendingId = "";
      return;
    }
    const table = this.tables.at(-1);
    if (table && (name === "td" || name === "th")) {
      table.row ??= [];
      table.cellStart = this.out.length;
      if (table.rows.length === 0) table.heading.push(name === "th");
      return;
    }
    if (table && name === "tr") {
      table.row = [];
      return;
    }
    if (name === "table") {
      this.tables.push({ rows: [], row: null, cellStart: this.out.length, heading: [], caption: "" });
      this.out += "\n\n";
      return;
    }
    if (name === "pre") {
      this.out += "\n\n";
      this.pre = { start: this.out.length, language: language || this.languageHint };
      return;
    }
    if (name === "code") {
      this.out += "`";
      return;
    }
    if (name === "br") {
      this.out += table ? " " : "\n";
      return;
    }
    if (name === "hr") {
      this.out += "\n\n---\n\n";
      return;
    }
    if (name === "ul" || name === "ol") {
      this.lists.push({ ordered: name === "ol", count: 0 });
      this.out += "\n";
      return;
    }
    if (name === "li") {
      const list = this.lists.at(-1);
      const indent = "  ".repeat(Math.max(0, this.lists.length - 1));
      if (list) list.count += 1;
      this.out += `\n${indent}${list?.ordered ? `${list.count}.` : "-"} `;
      return;
    }
    if (name === "dt") {
      this.out += "\n\n";
      this.term = this.out.length;
      return;
    }
    if (name === "dd") {
      this.out += "\n: ";
      return;
    }
    if (name === "summary") {
      this.out += "\n\n**";
      return;
    }
    if (BLOCKS.has(name)) this.out += "\n\n";
  }

  close(name: string): void {
    if (this.skip) {
      if (name === this.skip.name && (this.skip.depth -= 1) === 0) this.skip = null;
      return;
    }
    if (this.pre) {
      if (name !== "pre") return;
      const code = this.out.slice(this.pre.start).replace(/^\n+|\s+$/g, "");
      const fence = code.includes("```") ? "````" : "```";
      this.out = `${this.out.slice(0, this.pre.start)}${fence}${this.pre.language}\n${code}\n${fence}\n\n`;
      this.pre = null;
      return;
    }
    const level = /^h([1-6])$/.exec(name);
    if (level && this.heading) {
      const title = this.out
        .slice(this.heading.start)
        .replace(/[¶§#]\s*$/, "")
        .replace(/\s+/g, " ")
        .replace(/`/g, "")
        .trim();
      const anchor = title ? this.uniqueAnchor(this.heading.anchor || slugOf(title)) : "";
      this.out = this.out.slice(0, this.heading.start - 2);
      if (title) this.out += `\n\n${"#".repeat(this.heading.level)} ${title}${anchor ? ` {#${anchor}}` : ""}\n\n`;
      this.heading = null;
      return;
    }
    const table = this.tables.at(-1);
    if (table && (name === "td" || name === "th")) {
      const cell = this.out.slice(table.cellStart).replace(/\s+/g, " ").replace(/[\\|]/g, "\\$&").trim();
      this.out = this.out.slice(0, table.cellStart);
      (table.row ??= []).push(cell);
      return;
    }
    if (table && name === "tr") {
      if (table.row?.some((cell) => cell)) table.rows.push(table.row);
      table.row = null;
      return;
    }
    if (table && name === "caption") {
      table.caption = this.out.slice(table.cellStart).replace(/\s+/g, " ").trim();
      this.out = this.out.slice(0, table.cellStart);
      return;
    }
    if (name === "table" && table) {
      this.tables.pop();
      this.out = this.out.slice(0, table.cellStart) + renderTable(table);
      return;
    }
    if (name === "code") {
      this.out += "`";
      return;
    }
    if (name === "ul" || name === "ol") {
      this.lists.pop();
      this.out += "\n";
      return;
    }
    if (name === "dt" && this.term !== null) {
      const term = this.out.slice(this.term).replace(/\s+/g, " ").trim();
      this.out = `${this.out.slice(0, this.term)}${term ? `**${term}**` : ""}`;
      this.term = null;
      return;
    }
    if (name === "dd") {
      this.out += "\n";
      return;
    }
    if (name === "summary") {
      this.out += "**\n";
      return;
    }
    if (BLOCKS.has(name)) this.out += "\n\n";
  }
}

function renderTable(table: TableState): string {
  if (!table.rows.length) return "\n\n";
  const width = Math.max(...table.rows.map((row) => row.length));
  const rows = table.rows.map((row) => [...row, ...Array<string>(width - row.length).fill("")]);
  if (width === 1) return `\n\n${rows.map((row) => row[0]).join("\n")}\n\n`;
  const line = (row: string[]) => `| ${row.map((cell) => cell || " ").join(" | ")} |`;
  const [head, ...rest] = rows;
  const caption = table.caption ? `${table.caption}\n\n` : "";
  return `\n\n${caption}${line(head!)}\n| ${Array<string>(width).fill("---").join(" | ")} |\n${rest.map(line).join("\n")}\n\n`;
}

function tidy(text: string): string {
  const lines: string[] = [];
  let fenced = "";
  for (const raw of text.split("\n")) {
    const fence = /^\s*(`{3,})/.exec(raw);
    if (fenced) {
      lines.push(raw.replace(/\s+$/, ""));
      if (fence && fence[1] === fenced && raw.trim() === fenced) fenced = "";
      continue;
    }
    if (fence) fenced = fence[1]!;
    const line = /^\s*(?:[-*]|\d+\.) /.test(raw)
      ? raw.replace(/[ \t\f\v\r\u00a0]+$/, "").replace(/(\S)[ \t\u00a0]{2,}/g, "$1 ")
      : raw.replace(/[ \t\f\v\r\u00a0]+/g, " ").trim();
    if (/^(?:-|\d+\.|#{1,6}|\*\*\*\*|:)$/.test(line.trim())) continue;
    lines.push(line);
  }
  return lines
    .join("\n")
    .replace(/(?<!`)``(?!`)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function htmlMarkdown(html: string): string {
  const tokens = tokenize(html);
  return renderTokens(tokens, regionStart(tokens));
}

function renderTokens(tokens: Token[], region: { start: number; body: boolean }): string {
  const writer = new MarkdownWriter(region.body);
  const first = region.start < 0 ? 0 : region.start;
  const opener = tokens[first];
  const regionName = region.start >= 0 && opener?.kind === "open" ? opener.name : "";
  let depth = 0;
  for (let index = first; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "text") writer.text(token.text);
    else if (token.kind === "open") {
      if (index === first && regionName) {
        depth = 1;
        continue;
      }
      if (regionName && token.name === regionName && !token.selfClosing) depth += 1;
      writer.open(token);
    } else {
      if (regionName && token.name === regionName && (depth -= 1) === 0) break;
      writer.close(token.name);
    }
  }
  return tidy(writer.out);
}

function plainLength(markdown: string): number {
  return markdown
    .replace(/\{#[^}]*\}/g, "")
    .replace(/[#`|*>:-]/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

export function parseDocsHtml(html: string, pageUrl: URL): McpDocsHtml {
  const tokens = tokenize(html);
  const stack: Frame[] = [];
  let base = pageUrl;
  let baseSet = false;
  let title = "";
  let firstHeading = "";
  let canonical: URL | null = null;
  let generator = "";
  let appRoot = false;
  const links: URL[] = [];
  const nav: URL[] = [];
  const next: URL[] = [];
  const scripts: URL[] = [];
  const specs: URL[] = [];
  const inline: string[] = [];
  const json: string[] = [];
  const seen = new Set<string>();
  const inNav = () => stack.some((frame) => frame.nav);
  const add = (list: URL[], value: string) => {
    const url = resolved(value, base);
    if (!url || links.length + nav.length >= MAX_LINKS) return;
    const key = `${list === nav ? "n" : list === next ? "x" : "l"}${url.href}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(url);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "close") {
      const at = stack.map((frame) => frame.name).lastIndexOf(token.name);
      if (at >= 0) stack.length = at;
      continue;
    }
    if (token.kind !== "open") continue;
    const { name, attributes } = token;
    if (!token.selfClosing) stack.push({ name, nav: navElement(token) });
    if (APP_ROOTS.has(attributes.get("id") ?? "") && (name === "div" || name === "main" || name === "body")) appRoot = true;
    for (const attribute of SPEC_ATTRIBUTES) {
      const value = attributes.get(attribute);
      if (!value) continue;
      if (attribute === "data-url" && attributes.get("id") !== "api-reference") continue;
      if (attribute === "spec" && !name.includes("-")) continue;
      const url = resolved(value, base);
      if (url) specs.push(url);
    }
    if (name === "title" && !title) {
      const text = tokens[index + 1];
      if (text?.kind === "text") title = cleanText(text.text).slice(0, MAX_TITLE);
      continue;
    }
    if (name === "h1" && !firstHeading) {
      let text = "";
      for (let at = index + 1; at < tokens.length && at < index + 60; at += 1) {
        const inner = tokens[at]!;
        if (inner.kind === "close" && inner.name === "h1") break;
        if (inner.kind === "text") text += inner.text;
      }
      firstHeading = cleanText(text)
        .replace(/[¶§#]$/, "")
        .trim()
        .slice(0, MAX_TITLE);
      continue;
    }
    if (name === "base" && !baseSet) {
      const url = resolved(attributes.get("href") ?? "", pageUrl);
      if (url) base = url;
      baseSet = true;
      continue;
    }
    if (name === "meta") {
      if ((attributes.get("name") ?? "").toLowerCase() === "generator") generator = attributes.get("content") ?? "";
      continue;
    }
    if (name === "script") {
      const body = tokens[index + 1]?.kind === "text" ? (tokens[index + 1] as { text: string }).text : "";
      const type = (attributes.get("type") ?? "").toLowerCase();
      const src = attributes.get("src");
      if (src) add(scripts, src);
      else if (/json/.test(type)) json.push(body);
      else if (!type || /javascript|module/.test(type)) inline.push(body);
      continue;
    }
    const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/);
    if (name === "link") {
      const href = attributes.get("href") ?? "";
      if (rel.includes("canonical") && !canonical) canonical = resolved(href, base);
      else if (rel.includes("next")) add(next, href);
      else if (rel.includes("alternate") && !attributes.has("hreflang")) {
        const type = (attributes.get("type") ?? "").toLowerCase();
        if (/openapi|swagger|json|yaml|markdown/.test(type)) {
          const url = resolved(href, base);
          if (url && /json|yaml|openapi|swagger/.test(type)) specs.push(url);
          else if (url) add(links, href);
        }
      }
      continue;
    }
    if (name === "a" || name === "area") {
      const href = attributes.get("href") ?? "";
      if (!href || href.startsWith("#")) continue;
      const isNext = rel.includes("next") || classTokens(token).some((value) => /(?:^|[-_])next(?:$|[-_])/i.test(value));
      if (isNext) add(next, href);
      else add(inNav() ? nav : links, href);
      continue;
    }
    if (name === "iframe" || name === "frame") add(links, attributes.get("src") ?? "");
  }
  const markdown = renderTokens(tokens, regionStart(tokens));
  const textLength = plainLength(markdown);
  const jsShell =
    textLength < JS_SHELL_TEXT && (scripts.length > 0 || inline.some((body) => body.trim().length > 200)) && (appRoot || textLength < 80);
  return {
    title: title || firstHeading,
    markdown,
    links,
    nav,
    next,
    canonical,
    scripts,
    specs,
    jsShell,
    embedded: [...json, ...inline],
    generator,
  };
}

function lineOffsets(text: string): { line: string; start: number }[] {
  const lines: { line: string; start: number }[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    lines.push({ line, start });
    start += line.length + 1;
  }
  return lines;
}

export function docsSections(markdown: string): McpDocsSection[] {
  const sections: McpDocsSection[] = [];
  const open: McpDocsSection[] = [];
  let fenced = "";
  const lines = lineOffsets(markdown);
  const firstHeading = lines.find(({ line }) => HEADING.test(line));
  if (!firstHeading || markdown.slice(0, firstHeading.start).trim()) {
    sections.push({ anchor: "", title: "", level: 0, trail: [], start: 0, end: firstHeading ? firstHeading.start : markdown.length });
  }
  for (const { line, start } of lines) {
    const fence = /^(`{3,})/.exec(line);
    if (fenced) {
      if (fence && line.trim() === fenced) fenced = "";
      continue;
    }
    if (fence) {
      fenced = fence[1]!;
      continue;
    }
    const heading = HEADING.exec(line);
    if (!heading) continue;
    const level = heading[1]!.length;
    while (open.length && open.at(-1)!.level >= level) open.pop()!.end = start;
    const section: McpDocsSection = {
      anchor: heading[3] ?? "",
      title: heading[2]!.trim(),
      level,
      trail: open.map((parent) => parent.title),
      start,
      end: markdown.length,
    };
    sections.push(section);
    open.push(section);
  }
  return sections;
}

export function sectionText(markdown: string, anchor: string): string | null {
  const section = docsSections(markdown).find((entry) => entry.anchor === anchor);
  return section ? markdown.slice(section.start, section.end).trim() : null;
}

function innermost(sections: McpDocsSection[], offset: number): McpDocsSection | null {
  let best: McpDocsSection | null = null;
  for (const section of sections) {
    if (section.start <= offset && offset < Math.max(section.end, section.start + 1) && (!best || section.level >= best.level)) best = section;
  }
  return best;
}

function endpointSection(sections: McpDocsSection[], offset: number): McpDocsSection | null {
  let section = innermost(sections, offset);
  while (section && GENERIC_SECTION.test(section.title)) {
    const child = section;
    const parent = sections
      .filter((entry) => entry.level > 0 && entry.level < child.level && entry.start <= child.start && child.start < entry.end)
      .sort((a, b) => b.level - a.level)[0];
    if (!parent) break;
    section = parent;
  }
  return section;
}

function normalizedPath(raw: string): { host: string; path: string } | null {
  let value = raw.trim().replace(/^[`'"(*]+|[`'".,;:)\]*]+$/g, "");
  let host = "";
  if (/^https?:\/\//i.test(value)) {
    const holes: string[] = [];
    const shaped = value.replace(/\{[^}/]*\}/g, (match) => `zzhole${holes.push(match) - 1}zz`);
    if (!URL.canParse(shaped)) return null;
    const url = new URL(shaped);
    const restore = (text: string) => text.replace(/zzhole(\d+)zz/g, (_, at: string) => holes[Number(at)] ?? "");
    host = restore(url.host);
    value = restore(url.pathname);
  }
  while (value.endsWith(")") && (value.match(/\(/g) ?? []).length < (value.match(/\)/g) ?? []).length) value = value.slice(0, -1);
  value = value
    .split(/[?#]/)[0]!
    .replace(/%7B/gi, "{")
    .replace(/%7D/gi, "}")
    .replace(/%3C/gi, "<")
    .replace(/%3E/gi, ">")
    .replace(/<(?:[a-z]+:)?([A-Za-z_][\w-]*)>/g, "{$1}")
    .replace(/\((?:[a-z]+:)?([A-Za-z_][\w-]*)\)/g, "{$1}")
    .replace(/\/:([A-Za-z_][\w-]*)/g, "/{$1}")
    .replace(/\/{2,}/g, "/");
  if (!value.startsWith("/") || value.length > 300 || !/^[\w\-./{}~%@+,=$!*'()]*$/.test(value)) return null;
  if (value.length > 1) value = value.replace(/\/$/, "");
  return { host, path: value };
}

function curlHint(command: string): { method: string; target: string } | null {
  const explicit = /(?:^|\s)(?:-X|--request)\s*['"]?([A-Za-z]+)/.exec(command)?.[1]?.toUpperCase();
  const target = /(?:^|\s)['"]?(https?:\/\/[^\s'"]+)/.exec(command)?.[1] ?? /(?:--url)\s+['"]?([^\s'"]+)/.exec(command)?.[1] ?? "";
  if (!target) return null;
  const body = /(?:^|\s)(?:-d|--data(?:-raw|-binary|-urlencode)?|-F|--form|--json)\b/.test(command);
  const method = explicit ?? (body ? "POST" : "GET");
  return new RegExp(`^(?:${METHODS})$`).test(method) ? { method, target } : null;
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<=(?:^|[^\\])(?:\\\\)*)\|/)
    .map((cell) => cell.replace(/\\([\\|])/g, "$1").trim());
}

function cleanName(raw: string): string {
  const value = raw.replace(/[`*]/g, "").trim();
  const first = /^[A-Za-z_$@][\w$.[\]\-:@]*/.exec(value)?.[0] ?? "";
  return first.replace(/[:.]+$/, "").slice(0, 100);
}

function requiredOf(text: string): boolean | null {
  if (/\b(?:optional|not required)\b/i.test(text)) return false;
  if (/\b(?:required|mandatory)\b/i.test(text) || /^(?:yes|true|y|x|✓|✔)$/i.test(text.trim())) return true;
  if (/^(?:no|false|n|-)$/i.test(text.trim())) return false;
  return null;
}

function locationOf(text: string): McpDocsParamLocation {
  const lower = text.toLowerCase();
  if (/\bpath\b|url param|route param/.test(lower)) return "path";
  if (/\bquery\b|query ?string|search param/.test(lower)) return "query";
  if (/\bheaders?\b/.test(lower)) return "header";
  if (/\bbody\b|payload|form|request data|json/.test(lower)) return "body";
  return "";
}

function tableParams(lines: string[]): McpDocsParamHint[] {
  const params: McpDocsParamHint[] = [];
  let context: McpDocsParamLocation = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim().startsWith("|")) {
      if (line.trim() && /param|header|body|argument|field|attribute|propert/i.test(line) && line.length < 160) context = locationOf(line);
      continue;
    }
    const separator = lines[index + 1] ?? "";
    if (!/^\|?\s*:?-{3,}/.test(separator.trim())) continue;
    const header = splitRow(line).map((cell) => cell.replace(/[`*]/g, "").trim());
    const nameAt = header.findIndex((cell) => NAME_COLUMN.test(cell));
    if (nameAt < 0) continue;
    const typeAt = header.findIndex((cell) => TYPE_COLUMN.test(cell));
    const requiredAt = header.findIndex((cell) => REQUIRED_COLUMN.test(cell));
    const descriptionAt = header.findIndex((cell, at) => at !== nameAt && DESCRIPTION_COLUMN.test(cell));
    const locationAt = header.findIndex((cell) => LOCATION_COLUMN.test(cell));
    let at = index + 2;
    for (; at < lines.length && lines[at]!.trim().startsWith("|"); at += 1) {
      const cells = splitRow(lines[at]!);
      const name = cleanName(cells[nameAt] ?? "");
      if (!name) continue;
      const description = descriptionAt >= 0 ? (cells[descriptionAt] ?? "") : cells.filter((_, cell) => cell !== nameAt).join(" ");
      const required = requiredAt >= 0 ? requiredOf(cells[requiredAt] ?? "") : requiredOf(`${cells[nameAt] ?? ""} ${description}`);
      params.push({
        name,
        type: typeAt >= 0 ? (cells[typeAt] ?? "").replace(/[`*]/g, "").slice(0, 80) : "",
        required,
        location: locationAt >= 0 ? locationOf(cells[locationAt] ?? "") : context,
        description: description.slice(0, 500),
      });
    }
    index = at - 1;
  }
  return params;
}

function definitionParams(lines: string[]): McpDocsParamHint[] {
  const params: McpDocsParamHint[] = [];
  let context: McpDocsParamLocation = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    const term = /^\*\*(.+)\*\*$/.exec(line);
    if (!term) {
      if (line && !line.startsWith(":") && /param|header|body|argument/i.test(line) && line.length < 160) context = locationOf(line);
      continue;
    }
    const definition: string[] = [];
    for (let at = index + 1; at < lines.length && lines[at]!.trim().startsWith(":"); at += 1) definition.push(lines[at]!.trim().slice(1).trim());
    if (!definition.length) continue;
    const name = cleanName(term[1]!);
    if (!name) continue;
    const description = definition.join(" ");
    const typed = /\(([^)]{1,80})\)/.exec(term[1]!)?.[1] ?? /^\(?([a-z][\w[\]<>|, ]{0,40})\)?[,:–-]/i.exec(description)?.[1] ?? "";
    params.push({
      name,
      type: typed.split(",")[0]!.trim(),
      required: requiredOf(`${term[1]} ${description}`),
      location: context,
      description: description.slice(0, 500),
    });
  }
  return params;
}

function paramsOf(sectionBody: string, path: string): McpDocsParamHint[] {
  const lines = sectionBody.split("\n");
  const found = [...tableParams(lines), ...definitionParams(lines)];
  const named = new Map<string, McpDocsParamHint>();
  for (const param of found) {
    const key = `${param.location}\n${param.name}`;
    if (!named.has(key) && named.size < MAX_PARAMS) named.set(key, param);
  }
  for (const match of path.matchAll(/\{([^}]+)\}/g)) {
    const name = match[1]!;
    const existing = [...named.values()].find((param) => param.name === name);
    if (existing) {
      existing.location ||= "path";
      existing.required ??= true;
    } else if (named.size < MAX_PARAMS) named.set(`path\n${name}`, { name, type: "", required: true, location: "path", description: "" });
  }
  return [...named.values()];
}

export function endpointHints(markdown: string, pageUrl: string): McpDocsEndpointHint[] {
  const sections = docsSections(markdown);
  const raw: { method: string; target: string; offset: number; source: McpDocsHintSource }[] = [];
  let fence: { marker: string; language: string; command: string; commandAt: number } | null = null;
  for (const { line, start } of lineOffsets(markdown)) {
    const marker = /^(`{3,})(\S*)/.exec(line);
    if (fence) {
      if (marker && line.trim() === fence.marker) {
        fence = null;
        continue;
      }
      const http = HTTP_LINE.exec(line);
      if (http) {
        raw.push({
          method: http[1]!,
          target: http[2]!,
          offset: start,
          source: fence.language === "http" || /HTTP\/\d/.test(line) ? "http" : "code",
        });
        continue;
      }
      const joined = fence.command ? `${fence.command} ${line.trim()}` : line.trim();
      const continues = /\\\s*$/.test(line);
      if (/^\$?\s*curl\b/.test(joined)) {
        if (continues) {
          fence.command = joined.replace(/\\\s*$/, "");
          fence.commandAt = fence.commandAt || start;
          continue;
        }
        const curl = curlHint(joined);
        if (curl) raw.push({ ...curl, offset: fence.commandAt || start, source: "curl" });
        fence.command = "";
        fence.commandAt = 0;
        continue;
      }
      for (const match of line.matchAll(METHOD_PATH))
        raw.push({ method: match[1]!.toUpperCase(), target: match[2]!, offset: start, source: "code" });
      continue;
    }
    if (marker) {
      fence = { marker: marker[1]!, language: marker[2]!.toLowerCase(), command: "", commandAt: 0 };
      continue;
    }
    const heading = HEADING.exec(line);
    const text = heading ? heading[2]! : line;
    for (const match of ` ${text}`.matchAll(METHOD_PATH)) {
      const shouted = match[1] === match[1]!.toUpperCase();
      if (!shouted && match[2]!.length < 3) continue;
      raw.push({ method: match[1]!.toUpperCase(), target: match[2]!, offset: start, source: heading ? "heading" : "text" });
    }
  }
  const best = new Map<string, McpDocsEndpointHint & { rank: number }>();
  for (const entry of raw) {
    if (best.size >= MAX_HINTS) break;
    const target = normalizedPath(entry.target);
    if (!target || (target.path === "/" && entry.source === "text")) continue;
    const section = endpointSection(sections, entry.offset);
    const body = section ? markdown.slice(section.start, section.end) : markdown;
    const params = paramsOf(body, target.path);
    const hint = {
      method: entry.method,
      path: target.path,
      host: target.host,
      pageUrl,
      anchor: section?.anchor ?? "",
      section: section?.title ?? "",
      source: entry.source,
      params,
      rank: SOURCE_RANK[entry.source] + params.filter((param) => param.location !== "path" || param.description).length * 10,
    };
    const key = `${hint.method} ${hint.host}${hint.path}`;
    const current = best.get(key);
    if (!current || hint.rank > current.rank) best.set(key, hint);
  }
  return [...best.values()].map((hint) => ({
    method: hint.method,
    path: hint.path,
    host: hint.host,
    pageUrl: hint.pageUrl,
    anchor: hint.anchor,
    section: hint.section,
    source: hint.source,
    params: hint.params,
  }));
}
