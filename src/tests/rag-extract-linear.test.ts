import assert from "node:assert/strict";
import { test } from "bun:test";
import { performance } from "node:perf_hooks";
import * as current from "@/lib/rag/extract";
import { isZip, readZipText, zipEntries } from "@/lib/rag/zip";
import type { Extraction, VectorFileError, ZipEntry } from "@/types/rag";

const MAX_EPUB_CHAPTERS = 2000;
const MAX_EPUB_TEXT_BYTES = 64 * 1024 * 1024;
const EPUB_META_BYTES = 4 * 1024 * 1024;

function failure(code: VectorFileError["code"], message: string): Extraction {
  return { kind: "error", error: { code, message } };
}

function decodeEntities(text: string): string {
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

function htmlText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?(p|div|section|article|header|footer|li|ul|ol|tr|table|h[1-6]|blockquote|pre|dt|dd)\b[^>]*>/gi, "\n")
      .replace(/<\/t[dh]\s*>/gi, "\t")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n");
}

function wordXmlText(xml: string): string {
  const out: string[] = [];
  const pattern = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>|<\/w:p>/g;
  for (const match of xml.matchAll(pattern)) {
    const token = match[0];
    if (match[1] !== undefined) out.push(decodeEntities(match[1]));
    else if (token.startsWith("<w:tab")) out.push("\t");
    else out.push("\n");
  }
  return out.join("");
}

function drawingXmlText(xml: string): string {
  const out: string[] = [];
  for (const match of xml.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>|<\/a:p>|<a:br\b[^>]*\/>/g)) {
    out.push(match[1] !== undefined ? decodeEntities(match[1]) : "\n");
  }
  return out.join("");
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

function xlsxText(bytes: Uint8Array, entries: ZipEntry[]): string | null {
  const sheets = numbered(entries, /^xl\/worksheets\/sheet(\d+)\.xml$/);
  if (!sheets.length) return null;
  const shared = [...(readZipText(bytes, entries, "xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) =>
    decodeEntities([...match[1]!.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => t[1]).join("")),
  );
  return sheets
    .map((name) => {
      const xml = readZipText(bytes, entries, name) ?? "";
      const rows = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
        [...row[1]!.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)]
          .map((cell) => {
            const attrs = cell[1] ?? "";
            const inner = cell[2] ?? "";
            const value = /<v>([^<]*)<\/v>/.exec(inner)?.[1];
            if (/\bt="s"/.test(attrs) && value !== undefined) return shared[Number(value)] ?? "";
            const inline = [...inner.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => t[1]).join("");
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

function epubSpine(packageXml: string, packagePath: string): string[] {
  const manifest = new Map<string, { href: string; media: string }>();
  for (const match of packageXml.matchAll(/<(?:opf:)?item\b[^>]*>/gi)) {
    const id = attributeOf(match[0], "id");
    const href = attributeOf(match[0], "href");
    if (id && href) manifest.set(id, { href, media: attributeOf(match[0], "media-type").toLowerCase() });
  }
  const spine: string[] = [];
  for (const match of packageXml.matchAll(/<(?:opf:)?itemref\b[^>]*>/gi)) {
    if (spine.length >= MAX_EPUB_CHAPTERS) break;
    const item = manifest.get(attributeOf(match[0], "idref"));
    if (!item || (item.media && !item.media.includes("html"))) continue;
    spine.push(joinPath(packagePath, item.href));
  }
  return spine;
}

function epubText(bytes: Uint8Array): Extraction {
  if (!isZip(bytes)) return failure("invalid_file", "the .epub file is not a valid EPUB archive");
  const entries = zipEntries(bytes);
  const container = readZipText(bytes, entries, "META-INF/container.xml", EPUB_META_BYTES);
  const rootfile = container ? /<rootfile\b[^>]*>/i.exec(container)?.[0] : undefined;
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

const RANDOM_INPUTS_PER_FUNCTION = 4000;
const PACKAGE_PATH = "OEBPS/content.opf";
const SMALL_BYTES = 512 * 1024;
const LARGE_BYTES = 2 * 1024 * 1024;
const GROWTH_FACTOR = 8;
const GROWTH_SLACK_MS = 250;
const GROWTH_ATTEMPTS = 3;
const CODE_UNITS_PER_DOCUMENT = 64;
const LARGE_CEILING_MS = 4000;

type Mismatch<T> = { input: T; actual: unknown; expected: unknown };

function storedZip(files: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInputs(seed: number, alphabet: string[], maxTokens = 24): string[] {
  const random = seededRandom(seed);
  return Array.from({ length: RANDOM_INPUTS_PER_FUNCTION }, () => {
    const count = Math.floor(random() * (maxTokens + 1));
    let text = "";
    for (let index = 0; index < count; index++) text += alphabet[Math.floor(random() * alphabet.length)];
    return text;
  });
}

function pairs(first: string[], second: string[]): [string, string][] {
  return first.map((item, index) => [item, second[index] ?? ""]);
}

function mismatches<T>(inputs: T[], actual: (input: T) => unknown, expected: (input: T) => unknown): Mismatch<T>[] {
  const found: Mismatch<T>[] = [];
  for (const input of inputs) {
    const result = { actual: actual(input), expected: expected(input) };
    try {
      assert.deepStrictEqual(result.actual, result.expected);
    } catch {
      found.push({ input, ...result });
    }
  }
  return found.slice(0, 5);
}

function extracted(filename: string, files: Record<string, string>): Extraction {
  return current.extractDocument({ filename, contentType: "", payload: storedZip(files) });
}

function docxFiles(body: string, notes?: string): Record<string, string> {
  return notes === undefined ? { "word/document.xml": body } : { "word/document.xml": body, "word/footnotes.xml": notes };
}

function pptxFiles(slide: string, notes: string): Record<string, string> {
  return { "ppt/slides/slide1.xml": slide, "ppt/notesSlides/notesSlide1.xml": notes };
}

function xlsxFiles(shared: string, sheet: string): Record<string, string> {
  return { "xl/sharedStrings.xml": shared, "xl/worksheets/sheet1.xml": sheet };
}

const EPUB_PACKAGE = [
  "<package><manifest>",
  '<item id="c1" href="text/one.xhtml" media-type="application/xhtml+xml"/>',
  '</manifest><spine><itemref idref="c1"/></spine></package>',
].join("");

function epubFiles(container: string, packageXml = EPUB_PACKAGE): Record<string, string> {
  return {
    mimetype: "application/epub+zip",
    "META-INF/container.xml": container,
    [PACKAGE_PATH]: packageXml,
    "OEBPS/text/one.xhtml": "<html><body><h1>Chapter one</h1><p>Fox &amp; hound</p></body></html>",
  };
}

function legacyOffice(extension: string, files: Record<string, string>): Extraction {
  return officeText(storedZip(files), extension);
}

const HTML_EDGE_CASES = [
  "",
  "<html><style>p{}</style><body><h1>Title</h1><p>A &amp; B</p><script>x()</script></body></html>",
  "<p>Hi</p>",
  "<html><body><h1>Chapter one</h1><p>Fox &amp; hound</p></body></html>",
  "<html><body><p>Second chapter</p><script>skip()</script></body></html>",
  "<!-- a",
  "<!-- a --> b <!-- c",
  "<!-->x-->y",
  "<!--->z",
  "a<!---->b",
  "<!-- <script> -->x</script>y",
  "<script><!-- </script> -->z",
  "<<!-- x -->p>y",
  "<script>a</script>b",
  "<script>a</script >b",
  "<SCRIPT>a</sCrIpT\n>b",
  "<script>a",
  "<script>a</script",
  "<script x='</script>'>y</script>z",
  "<scripts>a</scripts>b",
  "<script>a</style></script>b",
  "<style>a<script>b</style>c</script>d",
  "<svg><path/></svg >e",
  "<noscript>a</noscript>b",
  "<template>t</template>u",
  "<scriptK>a</script>",
  "<script>a</script >b",
  "<script>a</script﻿>b",
  "<script>a</script  >b",
  "<script>a</scrİpt>b",
  "<script/>a</script>b",
  "<script</script>c",
  "<blocKquote>q</blockquote>",
  "<blockquote>q</blockquote>",
  "<BlockQuote cite=x>q</BLOCKQUOTE>",
  "<p",
  "<p>",
  "p>",
  ">",
  "<>",
  "<<>",
  "< >",
  "a<b>c",
  "<p a='>'>x",
  "<p\n>a</p\t>",
  "<br>",
  "<br/>",
  "<BR />",
  "<br   x>",
  "<br />",
  "<br >",
  "</br>",
  "<brx>",
  "<td>a</td><td>b</td >",
  "</TH\t>",
  "</td",
  "<tr><td>1</td></tr>",
  "<h1>T</h1><h7>x</h7>",
  "<h1x>a",
  "<p_>a",
  "<pre>a  b</pre>",
  "<prex>a",
  "<div\n class=x>a</div>",
  "<div/>a",
  "<p/>",
  "</ p>",
  "<//p>",
  "&amp;lt;",
  "&#60;p&#62;",
  "&#x3c;script&#x3e;x&#x3c;/script&#x3e;",
  "&#0;",
  "&#x110000;",
  "&#1114111;",
  "&nbsp;&nbsp;x",
  "&",
  "&#",
  "&#x;",
  "&amp",
  "&AMP;",
  "&#X41;",
  "&&amp;;",
  "a \t\f\v b",
  "a \n b",
  "  \n  \n  ",
  "a  b",
  "\r\n<p>\r\n</p>\r\n",
  "<![CDATA[<p>x</p>]]>",
  '<a href="x">link</a>',
  "<!DOCTYPE html>",
  "<?xml version='1.0'?>",
  "<a title='a > b'>c</a>",
  "<<p>>",
  "<p<p>>",
  "x".repeat(40) + "<" + " ".repeat(40),
];

const HTML_ALPHABET = [
  "<",
  ">",
  "/",
  "!",
  "-",
  "<!--",
  "-->",
  "<script",
  "</script",
  "<SCRIPT",
  "<style",
  "</style>",
  "<svg",
  "</SvG >",
  "<noscript",
  "</noscript>",
  "<template",
  "</template\n>",
  "<br",
  "<BR/>",
  "<p",
  "</p>",
  "<P ",
  "<pre",
  "<h1",
  "<h7",
  "<td",
  "</td",
  "</TH>",
  "<b>",
  "blockquote",
  "<div",
  "&amp;",
  "&#",
  "&#x",
  "&#60;",
  "&#x3c;",
  "&nbsp;",
  "&lt",
  ";",
  "1",
  "a",
  "x",
  "p",
  "_",
  "=",
  '"',
  "'",
  " ",
  "  ",
  "\t",
  "\n",
  "\f",
  "\v",
  "\r",
  " ",
  " ",
  "﻿",
  "K",
  "ſ",
  "İ",
  "ı",
  "K",
  "S",
];

const WORD_EDGE_CASES = [
  '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve">world &amp; more</w:t></w:r></w:p>' +
    "<w:p><w:r><w:instrText>PAGE</w:instrText><w:t>Second</w:t></w:r></w:p></w:body></w:document>",
  "<w:p><w:t>Note</w:t></w:p>",
  "",
  "<w:t>a</w:t>",
  '<w:t xml:space="preserve"> a </w:t>',
  "<w:t>a",
  "</w:t>",
  "</w:t><w:t>b</w:t>",
  "<w:t>a<b/></w:t>",
  "<w:tab/>",
  "<w:tab />",
  "<w:tabs/>",
  "<w:br/>",
  '<w:br w:type="page"/>',
  "<w:br>",
  "<w:brx/>",
  "<w:cr/>",
  "<w:br  / >",
  "<w:br/ >",
  "<w:br />",
  "</w:p>",
  "<w:p></w:p>",
  "<w:t a>b</w:t>",
  "<w:t\tx>y</w:t>",
  "<w:tx>y</w:t>",
  "<w:t>&amp;&#65;&#x1F600;</w:t>",
  "<w:t></w:t>",
  "<w:t/>",
  "<w:t>>a</w:t>",
  "<w:t a>b<w:t>c</w:t>",
  "<W:T>a</W:T>",
  '<w:t a=">">b</w:t>',
  "<w:br <w:t>a</w:t> />",
  "<w:t",
  "<w:t ",
  "<w:br ",
  "<w:t <w:t <w:t a>b</w:t>",
  "<w:t a>b<w:t a>c</w:t>",
  "<![CDATA[<w:t>x</w:t>]]>",
];

const WORD_ALPHABET = [
  "<w:t",
  "<w:t>",
  "</w:t>",
  "<w:tab/>",
  "<w:tab",
  "<w:br",
  "<w:cr",
  "<w:br/>",
  "/>",
  "</w:p>",
  "<w:p>",
  "<w:r>",
  ">",
  "<",
  "/",
  " ",
  "\t",
  " ",
  "a",
  "&amp;",
  "&#65;",
  "&#",
  "<w:tbl>",
  "\n",
  'xml:space="preserve"',
  "w",
  ":",
  "_",
  "t",
];

const DRAWING_EDGE_CASES = [
  "<a:p><a:t>Second slide</a:t></a:p>",
  "<a:p><a:t>First</a:t></a:p>",
  "",
  "<a:t>a",
  "</a:t>",
  '<a:t lang="en">x</a:t>',
  "<a:br/>",
  "<a:br>",
  "<a:brx/>",
  '<a:br a="1" />',
  "</a:p></a:p>",
  "<a:t></a:t>",
  "<a:t\nx>y</a:t>",
  "<a:tab/>",
  "<w:t>x</w:t>",
  "<a:t>a<a:t>b</a:t>",
  "<A:T>a</A:T>",
];

const DRAWING_ALPHABET = [
  "<a:t",
  "<a:t>",
  "</a:t>",
  "<a:br",
  "<a:br/>",
  "/>",
  "</a:p>",
  "<a:p>",
  ">",
  "<",
  "/",
  " ",
  "\n",
  "a",
  "&amp;",
  "&#x41;",
  "<a:tab/>",
  "x",
  ":",
  "_",
];

const SHARED_EDGE_CASES = [
  "<sst><si><t>Name</t></si><si><t>Ada</t></si></sst>",
  "",
  "<si>",
  "<si><t>a</t>",
  '<si><r><t>a</t></r><r><t xml:space="preserve"> b</t></r></si>',
  "<si></si><si><t>&amp;</t></si>",
  "<si><t>a</si><t>b</t></si>",
  "</si><si><t>z</t></si>",
  "<si ><t>x</t></si>",
  "<si><t/></si>",
];

const SHEET_EDGE_CASES = [
  '<row r="1"><c t="s"><v>0</v></c><c><v>42</v></c></row><row r="2"><c t="s"><v>1</v></c><c t="inlineStr"><is><t>x</t></is></c></row>',
  "",
  "<row>",
  "<row></row>",
  "<row><c>",
  "<row><c></row>",
  "<row><c/></row>",
  "<row><c><v>1</v></c>",
  "<rows><c><v>1</v></c></rows>",
  "<row><cx><v>1</v></cx></row>",
  '<row><c t="s"></c><c t="s"><v></v></c><c t="s"><v>9</v></c></row>',
  '<row><c t="str"><v>a&amp;b</v></c><c xt="s"><v>0</v></c></row>',
  "<row><c><t>a</t><v>1</v></c><c><v>1<v>2</v></c></row>",
  "<row><c><v>x</v><v>y</v></c></row>",
  '<row><c <c t="s"><v>0</v></c></row>',
  '<row><c t="s"><v>0</v></c></row></row><row></row>',
  '<row a=">"><c><v>1</v></c></row>',
];

const SHARED_ALPHABET = ["<si>", "</si>", "<t>", "<t", "</t>", "<r>", "</r>", " ", ">", "<", "/", "a", "&amp;", "&#66;", "si", "\n"];

const SHEET_ALPHABET = [
  "<row",
  "<row>",
  "</row>",
  "<rows",
  "<c",
  "<c>",
  "</c>",
  "<cx",
  ' t="s"',
  't="s"',
  "<v>",
  "</v>",
  "0",
  "1",
  "2",
  "<t>",
  "</t>",
  "<is>",
  "</is>",
  ">",
  "<",
  "/",
  " ",
  "x",
  "&lt;",
  "&#",
  "\n",
];

const SPINE_EDGE_CASES = [
  [
    "<package><manifest>",
    '<item id="c2" href="text/two.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="c1" href="text/one.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
    "</manifest><spine>",
    '<itemref idref="c1"/><itemref idref="css"/><itemref idref="c2"/>',
    "</spine></package>",
  ].join(""),
  "",
  "<item",
  "<item id='a' href='x.xhtml'",
  "<item id='a' href='x.xhtml'><itemref idref='a'>",
  '<opf:item id="a" href="a.html"/><opf:itemref idref="a"/>',
  "<OPF:ITEM ID='a' HREF='b.xhtml'/><ItemRef IdRef='a'/>",
  "<items id='a' href='x'/><itemref idref='a'/>",
  "<item id='a' href='x'/><itemrefs idref='a'/>",
  "<item id = 'a' href\n=\n\"../up/x.html#frag\"/><itemref idref='a'/>",
  "<item id='a&amp;b' href='x&#47;y.html'/><itemref idref='a&amp;b'/>",
  "<item id=a href=x/><itemref idref=a/>",
  "<item idref='a' id='b' href='y.html'/><itemref id='b' idref='b'/>",
  "<item id='a' href='x' media-type='image/png'/><itemref idref='a'/>",
  "<item id='a' href='x' media-type=''/><itemref idref='a'/>",
  "<item id='a\" href='x'/><itemref idref='a\"/>",
  '<item id="a\' href="x"/>',
  "<opf:<item id='a' href='q'/><itemref idref='a'>",
];

const SPINE_ALPHABET = [
  "<item",
  "<ITEM",
  "<opf:item",
  "<itemref",
  "<opf:itemref",
  "<items",
  "<opf:",
  ' id="a"',
  " id='b'",
  ' idref="a"',
  " idref='b'",
  ' href="x.xhtml"',
  " href='../y.html'",
  ' media-type="application/xhtml+xml"',
  ' media-type="text/css"',
  "/>",
  ">",
  "<",
  " ",
  "=",
  '"',
  "'",
  "id",
  "idref",
  "&amp;",
  "a",
  "b",
  "\n",
  "#",
];

const CONTAINER_EDGE_CASES = [
  '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  "<container></container>",
  "",
  "<rootfile",
  "<rootfile full-path='OEBPS/content.opf'",
  "<rootfiles full-path='OEBPS/content.opf'><rootfile full-path='OEBPS/content.opf'/>",
  "<ROOTFILE FULL-PATH='OEBPS/content.opf'/>",
  "<rootfile full-path='missing.opf'/><rootfile full-path='OEBPS/content.opf'/>",
  '<rootfile full-path = "OEBPS/content.opf" >',
  "<rootfile full-path='OEBPS&#47;content.opf'/>",
  "<rootfile\nfull-path='OEBPS/content.opf'>",
  "<rootfile_ full-path='OEBPS/content.opf'>",
];

const CONTAINER_ALPHABET = [
  "<rootfile",
  "<rootfiles>",
  "<ROOTFILE",
  "<rootfile_",
  ' full-path="OEBPS/content.opf"',
  " full-path='OEBPS/content.opf'",
  ' full-path="missing.opf"',
  " full-path=",
  ">",
  "/>",
  "<",
  " ",
  "=",
  '"',
  "'",
  "a",
  "\n",
];

const ENTITY_ALPHABET = ["&", "#", "x", "X", ";", "0", "1", "6", "f", "F", "amp", "AMP", "lt", "gt", "quot", "apos", "nbsp", "a", " "];

test("htmlText matches the previous implementation on fixtures, edge cases, and random markup", () => {
  const inputs = [...HTML_EDGE_CASES, ...randomInputs(1, HTML_ALPHABET), ...randomInputs(2, HTML_ALPHABET, 60)];
  assert.deepEqual(mismatches(inputs, current.htmlText, htmlText), []);
});

test("decodeEntities matches the previous implementation on random entity text", () => {
  const inputs = randomInputs(3, ENTITY_ALPHABET, 30);
  assert.deepEqual(mismatches(inputs, current.decodeEntities, decodeEntities), []);
});

test("docx text matches the previous implementation on fixtures, edge cases, and random markup", () => {
  const bodies = [...WORD_EDGE_CASES, ...randomInputs(4, WORD_ALPHABET)];
  assert.deepEqual(
    mismatches(
      bodies,
      (body) => extracted("a.docx", docxFiles(body)),
      (body) => legacyOffice("docx", docxFiles(body)),
    ),
    [],
  );
  const withNotes = pairs(randomInputs(5, WORD_ALPHABET, 12), randomInputs(6, WORD_ALPHABET, 12)).slice(0, 1000);
  assert.deepEqual(
    mismatches(
      withNotes,
      ([body, notes]) => extracted("a.docx", docxFiles(body, notes)),
      ([body, notes]) => legacyOffice("docx", docxFiles(body, notes)),
    ),
    [],
  );
});

test("pptx text matches the previous implementation on fixtures, edge cases, and random markup", () => {
  const fixture = {
    "ppt/slides/slide2.xml": "<a:p><a:t>Second slide</a:t></a:p>",
    "ppt/slides/slide1.xml": "<a:p><a:t>First</a:t></a:p>",
  };
  assert.deepEqual(extracted("deck.pptx", fixture), legacyOffice("pptx", fixture));
  const slides = [
    ...pairs(DRAWING_EDGE_CASES, [...DRAWING_EDGE_CASES].reverse()),
    ...pairs(randomInputs(7, DRAWING_ALPHABET), randomInputs(8, DRAWING_ALPHABET, 8)),
  ];
  assert.deepEqual(
    mismatches(
      slides,
      ([slide, notes]) => extracted("deck.pptx", pptxFiles(slide, notes)),
      ([slide, notes]) => legacyOffice("pptx", pptxFiles(slide, notes)),
    ),
    [],
  );
});

test("xlsx text matches the previous implementation on fixtures, edge cases, and random markup", () => {
  const edgePairs = SHARED_EDGE_CASES.flatMap((shared) => SHEET_EDGE_CASES.map((sheet): [string, string] => [shared, sheet]));
  const sharedRandom = pairs(randomInputs(9, SHARED_ALPHABET), randomInputs(10, SHEET_ALPHABET, 4)).map(([shared, sheet]): [string, string] => [
    shared,
    `<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c>${sheet}</row>`,
  ]);
  const sheetRandom = pairs(randomInputs(11, SHARED_ALPHABET, 8), randomInputs(12, SHEET_ALPHABET, 32));
  assert.deepEqual(
    mismatches(
      [...edgePairs, ...sharedRandom, ...sheetRandom],
      ([shared, sheet]) => extracted("data.xlsx", xlsxFiles(shared, sheet)),
      ([shared, sheet]) => legacyOffice("xlsx", xlsxFiles(shared, sheet)),
    ),
    [],
  );
});

test("epubSpine matches the previous implementation on fixtures, edge cases, and random packages", () => {
  const inputs = [...SPINE_EDGE_CASES, ...randomInputs(13, SPINE_ALPHABET), ...randomInputs(14, SPINE_ALPHABET, 60)];
  assert.deepEqual(
    mismatches(
      inputs,
      (xml) => current.epubSpine(xml, PACKAGE_PATH),
      (xml) => epubSpine(xml, PACKAGE_PATH),
    ),
    [],
  );
});

test("epub container parsing matches the previous implementation on fixtures, edge cases, and random containers", () => {
  const inputs = [...CONTAINER_EDGE_CASES, ...randomInputs(15, CONTAINER_ALPHABET)];
  assert.deepEqual(
    mismatches(
      inputs,
      (container) => current.extractDocument({ filename: "book.epub", contentType: "", payload: storedZip(epubFiles(container)) }),
      (container) => epubText(storedZip(epubFiles(container))),
    ),
    [],
  );
  const packages = [...SPINE_EDGE_CASES, ...randomInputs(16, SPINE_ALPHABET, 16).slice(0, 1000)];
  const container = CONTAINER_EDGE_CASES[0]!;
  assert.deepEqual(
    mismatches(
      packages,
      (xml) => current.extractDocument({ filename: "book.epub", contentType: "", payload: storedZip(epubFiles(container, xml)) }),
      (xml) => epubText(storedZip(epubFiles(container, xml))),
    ),
    [],
  );
});

test("every UTF-16 code unit after a tag name is classified like the previous regular expressions", () => {
  const codeUnits = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code));
  const htmlTemplates = codeUnits.map((unit) =>
    [
      `<script>a</script${unit}>b`,
      `<script>a</script ${unit}>b`,
      `<${unit}cript>a</script>b`,
      `<scrip${unit}>a</script>b`,
      `<p${unit}>x`,
      `<${unit}>x`,
      `<br${unit}>x</t${unit}>`,
    ].join("|"),
  );
  assert.deepEqual(mismatches(htmlTemplates, current.htmlText, htmlText), []);
  const encodableUnits = codeUnits.filter((unit) => unit < "\ud800" || unit > "\udfff");
  const wordTemplates = Array.from({ length: Math.ceil(encodableUnits.length / CODE_UNITS_PER_DOCUMENT) }, (_, batch) =>
    encodableUnits
      .slice(batch * CODE_UNITS_PER_DOCUMENT, (batch + 1) * CODE_UNITS_PER_DOCUMENT)
      .map((unit) => `<w:t${unit}x>y</w:t><w:br${unit}/><w:t${unit}>z</w:t>`)
      .join(""),
  );
  assert.deepEqual(
    mismatches(
      wordTemplates,
      (body) => extracted("a.docx", docxFiles(body)),
      (body) => legacyOffice("docx", docxFiles(body)),
    ),
    [],
  );
  const spineTemplates = Array.from({ length: 0x10000 / CODE_UNITS_PER_DOCUMENT }, (_, batch) =>
    codeUnits
      .slice(batch * CODE_UNITS_PER_DOCUMENT, (batch + 1) * CODE_UNITS_PER_DOCUMENT)
      .map((unit) => `<item${unit} id='a' href='x.html'/><${unit}opf:itemref idref='a'/><itemref${unit} idref='a'>`)
      .join(""),
  );
  assert.deepEqual(
    mismatches(
      spineTemplates,
      (xml) => current.epubSpine(xml, PACKAGE_PATH),
      (xml) => epubSpine(xml, PACKAGE_PATH),
    ),
    [],
  );
});

function repeated(unit: string, bytes: number): string {
  return unit.repeat(Math.ceil(bytes / unit.length));
}

function fastestRun(run: () => unknown): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = performance.now();
    run();
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}

function assertLinear(label: string, prepare: (bytes: number) => () => unknown): void {
  const runSmall = prepare(SMALL_BYTES);
  const runLarge = prepare(LARGE_BYTES);
  const timings: string[] = [];
  for (let attempt = 0; attempt < GROWTH_ATTEMPTS; attempt++) {
    const small = fastestRun(runSmall);
    const large = fastestRun(runLarge);
    if (large < LARGE_CEILING_MS && large <= small * GROWTH_FACTOR + GROWTH_SLACK_MS) return;
    timings.push(`${small.toFixed(1)} ms at 0.5 MB, ${large.toFixed(1)} ms at 2 MB`);
  }
  assert.fail(`${label} grew faster than linear: ${timings.join("; ")}`);
}

function documentRun(filename: string, files: Record<string, string>): () => unknown {
  const payload = storedZip(files);
  return () => current.extractDocument({ filename, contentType: "", payload });
}

test("htmlText stays linear on repeated unterminated markup", () => {
  const units = [
    "<!--",
    "<script",
    "</script",
    "<style ",
    "<template",
    "<p ",
    "</p ",
    "<",
    "<<>",
    "<br ",
    "</td ",
    "&#",
    " \t\f\v",
    " \n ",
    "<script></scrip",
  ];
  for (const unit of units) {
    assertLinear(`htmlText ${JSON.stringify(unit)}`, (bytes) => {
      const html = repeated(unit, bytes);
      return () => current.htmlText(html);
    });
  }
});

test("decodeEntities stays linear on repeated entity prefixes", () => {
  for (const unit of ["&#", "&#x", "&#1", "&#x1", "&amp", "&"]) {
    assertLinear(`decodeEntities ${JSON.stringify(unit)}`, (bytes) => {
      const text = repeated(unit, bytes);
      return () => current.decodeEntities(text);
    });
  }
});

test("docx and pptx extraction stay linear on repeated unterminated runs", () => {
  for (const unit of ["<w:t ", "<w:t>", "<w:t>a<", "<w:t a>b", "<w:br ", "<w:cr ", "<w:br/", "</w:t>", "&#", " "]) {
    assertLinear(`docx ${JSON.stringify(unit)}`, (bytes) => documentRun("a.docx", docxFiles(repeated(unit, bytes))));
  }
  for (const unit of ["<a:t ", "<a:t>", "<a:t a>b", "<a:br ", "</a:t>"]) {
    assertLinear(`pptx ${JSON.stringify(unit)}`, (bytes) => documentRun("a.pptx", pptxFiles(repeated(unit, bytes), "")));
  }
});

test("xlsx extraction stays linear on repeated unterminated rows, cells, and strings", () => {
  const sheet = '<row><c t="s"><v>0</v></c></row>';
  for (const unit of ["<si>", "<si><t ", "<si><t>", "<t "]) {
    assertLinear(`shared ${JSON.stringify(unit)}`, (bytes) => documentRun("a.xlsx", xlsxFiles(repeated(unit, bytes), sheet)));
  }
  for (const unit of ["<row>", "<row ", "<rows", "<v>"]) {
    assertLinear(`sheet ${JSON.stringify(unit)}`, (bytes) => documentRun("a.xlsx", xlsxFiles("", repeated(unit, bytes))));
  }
  for (const unit of ["<c ", "<c>", '<c t="s"', "<c><t ", "<c><v>"]) {
    assertLinear(`row ${JSON.stringify(unit)}`, (bytes) => documentRun("a.xlsx", xlsxFiles("", `<row>${repeated(unit, bytes)}</row>`)));
  }
  for (const unit of ["<t ", "<t>", "<v>", "<v>1<"]) {
    assertLinear(`cell ${JSON.stringify(unit)}`, (bytes) => documentRun("a.xlsx", xlsxFiles("", `<row><c>${repeated(unit, bytes)}</c></row>`)));
  }
});

test("epub package and container parsing stay linear on repeated unterminated tags", () => {
  for (const unit of ["<item ", "<opf:item ", "<itemref ", "<opf:itemref ", '<item id="', "<item id='a' href=\"", "<"]) {
    assertLinear(`epubSpine ${JSON.stringify(unit)}`, (bytes) => {
      const xml = repeated(unit, bytes);
      return () => current.epubSpine(xml, PACKAGE_PATH);
    });
  }
  for (const unit of [" id =", ' id="', " idref='"]) {
    assertLinear(`epubSpine attributes ${JSON.stringify(unit)}`, (bytes) => {
      const xml = `<item${repeated(unit, bytes)}><itemref${repeated(unit, bytes)}>`;
      return () => current.epubSpine(xml, PACKAGE_PATH);
    });
  }
  for (const unit of ["<rootfile ", "<rootfile", "<rootfile full-path='", "<"]) {
    assertLinear(`container ${JSON.stringify(unit)}`, (bytes) => documentRun("book.epub", epubFiles(repeated(unit, bytes))));
  }
});
