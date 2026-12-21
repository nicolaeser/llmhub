import { isZip, readZipText, zipEntries } from "@/lib/rag/zip";
import { asRecord } from "@/lib/gateway/core";
import type { Extraction, VectorFileError, ZipEntry } from "@/types/rag";

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "mdx",
  "rst",
  "adoc",
  "tex",
  "log",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "ndjson",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "xml",
  "svg",
  "rtf",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "go",
  "java",
  "kt",
  "kts",
  "scala",
  "swift",
  "m",
  "rs",
  "rb",
  "php",
  "py",
  "pyi",
  "r",
  "jl",
  "lua",
  "pl",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "bat",
  "sql",
  "graphql",
  "proto",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "mts",
  "cts",
  "tsx",
  "vue",
  "svelte",
  "css",
  "scss",
  "less",
  "dart",
  "ex",
  "exs",
  "erl",
  "hs",
  "clj",
  "fs",
  "vb",
  "groovy",
  "gradle",
  "tf",
  "hcl",
  "dockerfile",
  "makefile",
]);
const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml"]);
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
  avif: "image/avif",
};
const MAX_INVALID_RATIO = 0.01;
const MAX_EPUB_CHAPTERS = 2000;
const MAX_EPUB_TEXT_BYTES = 64 * 1024 * 1024;
const EPUB_META_BYTES = 4 * 1024 * 1024;
const SNIFF_BYTES = 8192;

function failure(code: VectorFileError["code"], message: string): Extraction {
  return { kind: "error", error: { code, message } };
}

export function extensionOf(filename: string): string {
  const base = filename.toLowerCase().split("/").pop() ?? "";
  if (base === "dockerfile" || base === "makefile") return base;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "nbsp") return " ";
    const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

type Search = (from: number) => number;
type MatchEnd = (at: number) => number;
type RunMarkup = { open: string; close: string; tab: string | null; breaks: string[]; paragraphEnd: string };

const SLASH = 0x2f;
const GREATER_THAN = 0x3e;
const SKIPPED_HTML_BLOCKS = ["script", "style", "noscript", "template", "svg"];
const SKIPPED_HTML_BLOCK_INITIALS = new Set(SKIPPED_HTML_BLOCKS.map((name) => name.charCodeAt(0)));
const BREAKING_HTML_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "li",
  "ul",
  "ol",
  "tr",
  "table",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "dt",
  "dd",
]);
const LONGEST_BREAKING_HTML_TAG = Math.max(...[...BREAKING_HTML_TAGS].map((name) => name.length));
const WORD_RUNS: RunMarkup = { open: "<w:t", close: "</w:t>", tab: "<w:tab/>", breaks: ["<w:br", "<w:cr"], paragraphEnd: "</w:p>" };
const DRAWING_RUNS: RunMarkup = { open: "<a:t", close: "</a:t>", tab: null, breaks: ["<a:br"], paragraphEnd: "</a:p>" };

function isPatternSpace(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isWordCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function asciiLowerCode(code: number): number {
  return code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
}

function startsWithIgnoringAsciiCase(text: string, at: number, lowerWord: string): boolean {
  if (at + lowerWord.length > text.length) return false;
  for (let offset = 0; offset < lowerWord.length; offset++) {
    if (asciiLowerCode(text.charCodeAt(at + offset)) !== lowerWord.charCodeAt(offset)) return false;
  }
  return true;
}

function forwardSearch(find: Search): Search {
  let searchedFrom = Number.POSITIVE_INFINITY;
  let found = -1;
  return (from) => {
    if (from >= searchedFrom && (found === -1 || found >= from)) return found;
    searchedFrom = from;
    found = find(from);
    return found;
  };
}

function nextIndexOf(text: string, token: string): Search {
  return forwardSearch((from) => text.indexOf(token, from));
}

function replaceMarkup(text: string, matchEnd: MatchEnd, replacement: string): string {
  const parts: string[] = [];
  let kept = 0;
  for (let at = text.indexOf("<"); at !== -1;) {
    const end = matchEnd(at);
    if (end === -1) {
      at = text.indexOf("<", at + 1);
      continue;
    }
    parts.push(text.slice(kept, at), replacement);
    kept = end;
    at = text.indexOf("<", end);
  }
  if (!parts.length) return text;
  parts.push(text.slice(kept));
  return parts.join("");
}

function withoutComments(html: string): string {
  const nextCommentEnd = nextIndexOf(html, "-->");
  return replaceMarkup(
    html,
    (at) => {
      if (!html.startsWith("<!--", at)) return -1;
      const close = nextCommentEnd(at + 4);
      return close === -1 ? -1 : close + 3;
    },
    " ",
  );
}

function closingTagEnd(html: string, at: number, lowerName: string): number {
  if (html.charCodeAt(at + 1) !== SLASH || !startsWithIgnoringAsciiCase(html, at + 2, lowerName)) return -1;
  let end = at + 2 + lowerName.length;
  while (isPatternSpace(html.charCodeAt(end))) end += 1;
  return html.charCodeAt(end) === GREATER_THAN ? end + 1 : -1;
}

function closingTagSearch(html: string, lowerName: string): Search {
  return forwardSearch((from) => {
    for (let at = html.indexOf("</", from); at !== -1; at = html.indexOf("</", at + 1)) {
      if (closingTagEnd(html, at, lowerName) !== -1) return at;
    }
    return -1;
  });
}

function withoutSkippedBlocks(html: string): string {
  const closers = SKIPPED_HTML_BLOCKS.map((name) => ({ name, next: closingTagSearch(html, name) }));
  return replaceMarkup(
    html,
    (at) => {
      if (!SKIPPED_HTML_BLOCK_INITIALS.has(asciiLowerCode(html.charCodeAt(at + 1)))) return -1;
      for (const closer of closers) {
        const after = at + 1 + closer.name.length;
        if (!startsWithIgnoringAsciiCase(html, at + 1, closer.name) || isWordCode(html.charCodeAt(after))) continue;
        const close = closer.next(after);
        return close === -1 ? -1 : closingTagEnd(html, close, closer.name);
      }
      return -1;
    },
    " ",
  );
}

function withBreakingTagsAsNewlines(html: string): string {
  const nextGreaterThan = nextIndexOf(html, ">");
  return replaceMarkup(
    html,
    (at) => {
      const nameStart = html.charCodeAt(at + 1) === SLASH ? at + 2 : at + 1;
      let nameEnd = nameStart;
      while (nameEnd - nameStart <= LONGEST_BREAKING_HTML_TAG && isWordCode(html.charCodeAt(nameEnd))) nameEnd += 1;
      if (nameEnd === nameStart || !BREAKING_HTML_TAGS.has(html.slice(nameStart, nameEnd).toLowerCase())) return -1;
      const close = nextGreaterThan(nameEnd);
      return close === -1 ? -1 : close + 1;
    },
    "\n",
  );
}

function withTagsAsSpaces(html: string): string {
  const nextGreaterThan = nextIndexOf(html, ">");
  return replaceMarkup(
    html,
    (at) => {
      const close = nextGreaterThan(at + 1);
      return close > at + 1 ? close + 1 : -1;
    },
    " ",
  );
}

export function htmlText(html: string): string {
  const visible = withoutSkippedBlocks(withoutComments(html));
  const lines = withBreakingTagsAsNewlines(visible.replace(/<br\s*\/?>/gi, "\n"));
  const cells = lines.replace(/<\/t[dh]\s*>/gi, "\t");
  return decodeEntities(withTagsAsSpaces(cells))
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n");
}

function elementTextAt(
  xml: string,
  at: number,
  open: string,
  close: string,
  nextGreaterThan: Search,
  nextLessThan: Search,
): { text: string; end: number } | null {
  if (!xml.startsWith(open, at)) return null;
  const afterName = at + open.length;
  const code = xml.charCodeAt(afterName);
  if (code !== GREATER_THAN && !isPatternSpace(code)) return null;
  const tagEnd = nextGreaterThan(afterName);
  if (tagEnd === -1) return null;
  const textEnd = nextLessThan(tagEnd + 1);
  if (textEnd === -1 || !xml.startsWith(close, textEnd)) return null;
  return { text: xml.slice(tagEnd + 1, textEnd), end: textEnd + close.length };
}

function elementTexts(xml: string, open: string, close: string): string[] {
  const nextGreaterThan = nextIndexOf(xml, ">");
  const nextLessThan = nextIndexOf(xml, "<");
  const texts: string[] = [];
  for (let at = xml.indexOf("<"); at !== -1;) {
    const element = elementTextAt(xml, at, open, close, nextGreaterThan, nextLessThan);
    if (element) texts.push(element.text);
    at = xml.indexOf("<", element ? element.end : at + 1);
  }
  return texts;
}

function selfClosingBreakEnd(xml: string, at: number, breaks: string[], nextGreaterThan: Search): number {
  for (const name of breaks) {
    const afterName = at + name.length;
    if (!xml.startsWith(name, at) || isWordCode(xml.charCodeAt(afterName))) continue;
    const close = nextGreaterThan(afterName);
    return close > afterName && xml.charCodeAt(close - 1) === SLASH ? close + 1 : -1;
  }
  return -1;
}

function runText(xml: string, markup: RunMarkup): string {
  const nextGreaterThan = nextIndexOf(xml, ">");
  const nextLessThan = nextIndexOf(xml, "<");
  const out: string[] = [];
  for (let at = xml.indexOf("<"); at !== -1;) {
    const element = elementTextAt(xml, at, markup.open, markup.close, nextGreaterThan, nextLessThan);
    if (element) {
      out.push(decodeEntities(element.text));
      at = xml.indexOf("<", element.end);
      continue;
    }
    if (markup.tab !== null && xml.startsWith(markup.tab, at)) {
      out.push("\t");
      at = xml.indexOf("<", at + markup.tab.length);
      continue;
    }
    if (xml.startsWith(markup.paragraphEnd, at)) {
      out.push("\n");
      at = xml.indexOf("<", at + markup.paragraphEnd.length);
      continue;
    }
    const breakEnd = selfClosingBreakEnd(xml, at, markup.breaks, nextGreaterThan);
    if (breakEnd !== -1) out.push("\n");
    at = xml.indexOf("<", breakEnd === -1 ? at + 1 : breakEnd);
  }
  return out.join("");
}

function wordXmlText(xml: string): string {
  return runText(xml, WORD_RUNS);
}

function drawingXmlText(xml: string): string {
  return runText(xml, DRAWING_RUNS);
}

function numbered(entries: ZipEntry[], pattern: RegExp): string[] {
  return entries
    .map((entry) => ({ name: entry.name, n: Number(pattern.exec(entry.name)?.[1] ?? NaN) }))
    .filter((item) => Number.isFinite(item.n))
    .sort((a, b) => a.n - b.n)
    .map((item) => item.name);
}

function docxText(bytes: Uint8Array, entries: ZipEntry[]): string | null {
  const body = readZipText(bytes, entries, "word/document.xml");
  if (body === null) return null;
  const extras = ["word/footnotes.xml", "word/endnotes.xml"]
    .map((name) => readZipText(bytes, entries, name))
    .filter((xml): xml is string => xml !== null)
    .map(wordXmlText);
  return [wordXmlText(body), ...extras].join("\n\n");
}

function pptxText(bytes: Uint8Array, entries: ZipEntry[]): string | null {
  const slides = numbered(entries, /^ppt\/slides\/slide(\d+)\.xml$/);
  if (!slides.length) return null;
  return slides
    .map((name, i) => {
      const xml = readZipText(bytes, entries, name) ?? "";
      const notes = readZipText(bytes, entries, name.replace("slides/slide", "notesSlides/notesSlide"));
      return [`# ${i + 1}`, drawingXmlText(xml), notes ? drawingXmlText(notes) : ""].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

function enclosedBodies(xml: string, open: string, close: string): string[] {
  const bodies: string[] = [];
  for (let at = xml.indexOf(open); at !== -1;) {
    const end = xml.indexOf(close, at + open.length);
    if (end === -1) break;
    bodies.push(xml.slice(at + open.length, end));
    at = xml.indexOf(open, end + close.length);
  }
  return bodies;
}

function attributedBodies(xml: string, open: string, close: string): { attributes: string; body: string }[] {
  const elements: { attributes: string; body: string }[] = [];
  for (let at = xml.indexOf(open); at !== -1;) {
    const afterName = at + open.length;
    if (isWordCode(xml.charCodeAt(afterName))) {
      at = xml.indexOf(open, at + 1);
      continue;
    }
    const tagEnd = xml.indexOf(">", afterName);
    if (tagEnd === -1) break;
    const end = xml.indexOf(close, tagEnd + 1);
    if (end === -1) break;
    elements.push({ attributes: xml.slice(afterName, tagEnd), body: xml.slice(tagEnd + 1, end) });
    at = xml.indexOf(open, end + close.length);
  }
  return elements;
}

function xlsxText(bytes: Uint8Array, entries: ZipEntry[]): string | null {
  const sheets = numbered(entries, /^xl\/worksheets\/sheet(\d+)\.xml$/);
  if (!sheets.length) return null;
  const shared = enclosedBodies(readZipText(bytes, entries, "xl/sharedStrings.xml") ?? "", "<si>", "</si>").map((body) =>
    decodeEntities(elementTexts(body, "<t", "</t>").join("")),
  );
  return sheets
    .map((name) => {
      const xml = readZipText(bytes, entries, name) ?? "";
      const rows = attributedBodies(xml, "<row", "</row>").map((row) =>
        attributedBodies(row.body, "<c", "</c>")
          .map((cell) => {
            const value = /<v>([^<]*)<\/v>/.exec(cell.body)?.[1];
            if (/\bt="s"/.test(cell.attributes) && value !== undefined) return shared[Number(value)] ?? "";
            const inline = elementTexts(cell.body, "<t", "</t>").join("");
            return decodeEntities(inline || value || "");
          })
          .join("\t"),
      );
      return rows.join("\n");
    })
    .join("\n\n");
}

function attributeOf(tag: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  return decodeEntities(match?.[2] ?? match?.[3] ?? "");
}

function joinPath(base: string, href: string): string {
  const parts = base.split("/").slice(0, -1);
  for (const segment of decodeURIComponent(href.split("#")[0] ?? "").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function* openingTags(xml: string, lowerName: string, lowerPrefix = ""): Generator<string> {
  for (let at = xml.indexOf("<"); at !== -1;) {
    const nameStart = startsWithIgnoringAsciiCase(xml, at + 1, lowerPrefix) ? at + 1 + lowerPrefix.length : at + 1;
    const afterName = nameStart + lowerName.length;
    if (!startsWithIgnoringAsciiCase(xml, nameStart, lowerName) || isWordCode(xml.charCodeAt(afterName))) {
      at = xml.indexOf("<", at + 1);
      continue;
    }
    const tagEnd = xml.indexOf(">", afterName);
    if (tagEnd === -1) return;
    yield xml.slice(at, tagEnd + 1);
    at = xml.indexOf("<", tagEnd + 1);
  }
}

export function epubSpine(packageXml: string, packagePath: string): string[] {
  const manifest = new Map<string, { href: string; media: string }>();
  for (const tag of openingTags(packageXml, "item", "opf:")) {
    const id = attributeOf(tag, "id");
    const href = attributeOf(tag, "href");
    if (id && href) manifest.set(id, { href, media: attributeOf(tag, "media-type").toLowerCase() });
  }
  const spine: string[] = [];
  for (const tag of openingTags(packageXml, "itemref", "opf:")) {
    if (spine.length >= MAX_EPUB_CHAPTERS) break;
    const item = manifest.get(attributeOf(tag, "idref"));
    if (!item || (item.media && !item.media.includes("html"))) continue;
    spine.push(joinPath(packagePath, item.href));
  }
  return spine;
}

function epubText(bytes: Uint8Array): Extraction {
  if (!isZip(bytes)) return failure("invalid_file", "the .epub file is not a valid EPUB archive");
  const entries = zipEntries(bytes);
  const container = readZipText(bytes, entries, "META-INF/container.xml", EPUB_META_BYTES);
  const rootfile = container ? openingTags(container, "rootfile").next().value : undefined;
  const packagePath = rootfile ? attributeOf(rootfile, "full-path") : "";
  const packageXml = packagePath ? readZipText(bytes, entries, packagePath, EPUB_META_BYTES) : null;
  if (!container || !packageXml) return failure("invalid_file", "the .epub file has no readable package document");
  const chapters: string[] = [];
  let budget = MAX_EPUB_TEXT_BYTES;
  for (const name of epubSpine(packageXml, packagePath)) {
    if (budget <= 0) break;
    const xhtml = readZipText(bytes, entries, name, budget);
    if (xhtml === null) continue;
    budget -= Buffer.byteLength(xhtml);
    const text = htmlText(xhtml).trim();
    if (text) chapters.push(text);
  }
  if (!chapters.length) return failure("invalid_file", "the .epub file has no readable chapters");
  return { kind: "text", text: chapters.join("\n\n") };
}

function officeText(bytes: Uint8Array, extension: string): Extraction {
  if (!isZip(bytes)) return failure("invalid_file", `the .${extension} file is not a valid Office document`);
  const entries = zipEntries(bytes);
  const text = extension === "docx" ? docxText(bytes, entries) : extension === "pptx" ? pptxText(bytes, entries) : xlsxText(bytes, entries);
  if (text === null) return failure("invalid_file", `the .${extension} file has no readable content`);
  return { kind: "text", text };
}

export function decodeText(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  const sniff = bytes.subarray(0, SNIFF_BYTES);
  if (sniff.includes(0)) return null;
  const text = new TextDecoder("utf-8").decode(bytes);
  if (!text) return "";
  let invalid = 0;
  for (const char of text) if (char === "�") invalid += 1;
  return invalid / text.length > MAX_INVALID_RATIO ? null : text.replace(/^\uFEFF/, "");
}

function dataUrl(media: string, bytes: Uint8Array): string {
  return `data:${media};base64,${Buffer.from(bytes).toString("base64")}`;
}

export function extractDocument(input: { filename: string; contentType: string; payload: Uint8Array }): Extraction {
  const extension = extensionOf(input.filename);
  const media = input.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const bytes = input.payload;
  if (!bytes.byteLength) return failure("invalid_file", "the file is empty");
  if (extension === "pdf" || media === "application/pdf") {
    return { kind: "ocr", document: { type: "document_url", document_url: dataUrl("application/pdf", bytes) } };
  }
  const image = IMAGE_TYPES[extension] ?? (media.startsWith("image/") && media !== "image/svg+xml" ? media : "");
  if (image) return { kind: "ocr", document: { type: "image_url", image_url: dataUrl(image, bytes) } };
  if (extension === "docx" || extension === "pptx" || extension === "xlsx") return officeText(bytes, extension);
  if (extension === "epub" || media === "application/epub+zip") return epubText(bytes);
  if (["doc", "ppt", "xls", "odt", "odp", "ods", "pages", "key", "numbers", "zip"].includes(extension)) {
    return failure("unsupported_file", `.${extension} files are not supported; convert them to PDF, DOCX, or text`);
  }
  const text = decodeText(bytes);
  if (text === null) {
    return failure("unsupported_file", "the file is binary or not valid UTF-8 text");
  }
  const known =
    TEXT_EXTENSIONS.has(extension) ||
    HTML_EXTENSIONS.has(extension) ||
    media.startsWith("text/") ||
    media.includes("json") ||
    media.includes("xml");
  if (!known && extension && /[^\s\p{L}\p{N}\p{P}\p{S}]/u.test(text.slice(0, 2048).replace(/[\n\r\t]/g, ""))) {
    return failure("unsupported_file", `.${extension} files are not supported`);
  }
  if (HTML_EXTENSIONS.has(extension) || media === "text/html" || media === "application/xhtml+xml") {
    return { kind: "text", text: htmlText(text) };
  }
  return { kind: "text", text };
}

export function ocrText(json: unknown): string {
  const rec = asRecord(json);
  if (!rec) return "";
  if (Array.isArray(rec.pages)) {
    return rec.pages
      .map((page) => {
        const item = asRecord(page);
        return typeof item?.markdown === "string" ? item.markdown : typeof item?.text === "string" ? item.text : "";
      })
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof rec.text === "string") return rec.text;
  if (typeof rec.markdown === "string") return rec.markdown;
  return "";
}
