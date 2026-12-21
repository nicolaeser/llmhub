import { decodeEntities } from "@/lib/rag/extract";
import { listOf, recordOf, textOf } from "@/lib/rag/sync/files";
import { xmlEscape } from "@/lib/rag/sync/xml";

export type NotionBlock = { type: string; data: Record<string, unknown>; children: NotionBlock[] };

const DROPPED_ELEMENTS = new Set(["script", "style", "iframe", "object", "embed"]);

export function htmlDocument(title: string, body: string): string {
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${xmlEscape(title)}</title></head><body><h1>${xmlEscape(title)}</h1>\n${body}\n</body></html>\n`;
}

function tagEnd(html: string, open: number): number {
  let quote = "";
  for (let i = open + 1; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<") return -1;
    if (ch === ">") return i + 1;
  }
  return -1;
}

function nextTag(html: string, open: number): number {
  let quote = "";
  for (let i = open + 1; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<" || ch === ">") return ch === "<" ? i : -1;
  }
  return -1;
}

function tagAt(html: string, open: number): { name: string; closing: boolean; selfClosing: boolean; end: number } | null {
  const end = tagEnd(html, open);
  if (end < 0) return null;
  let i = open + 1;
  let closing = false;
  if (html[i] === "/") {
    closing = true;
    i += 1;
  }
  while (i < end && /\s/.test(html[i]!)) i += 1;
  const start = i;
  while (i < end && /[A-Za-z0-9:-]/.test(html[i]!)) i += 1;
  if (start === i) return null;
  let slash = end - 2;
  while (slash > open && /\s/.test(html[slash]!)) slash -= 1;
  return { name: html.slice(start, i).toLowerCase(), closing, selfClosing: !closing && html[slash] === "/", end };
}

function matchingClose(html: string, from: number, name: string): number {
  let depth = 1;
  let at = from;
  while (at < html.length && depth > 0) {
    const next = html.indexOf("<", at);
    if (next < 0) return html.length;
    const tag = tagAt(html, next);
    if (!tag) {
      at = next + 1;
      continue;
    }
    if (tag.name === name) {
      if (tag.closing) depth -= 1;
      else if (!tag.selfClosing) depth += 1;
      if (depth === 0) return tag.end;
    }
    at = tag.end;
  }
  return html.length;
}

function elementName(html: string, open: number): string {
  let i = open + 1;
  if (html[i] === "/" || html[i] === "!" || html[i] === "?") return "";
  while (i < html.length && /\s/.test(html[i]!)) i += 1;
  const start = i;
  while (i < html.length && /[A-Za-z0-9:-]/.test(html[i]!)) i += 1;
  return html.slice(start, i).toLowerCase();
}

function isEventHandler(name: string): boolean {
  return /^on[a-z]+$/i.test(name);
}

function cleanAttributes(body: string): string {
  const nameMatch = /^(\s*[A-Za-z][\w:-]*)([\s\S]*)$/.exec(body);
  if (!nameMatch) return body;
  const rest = nameMatch[2]!;
  let i = 0;
  let kept = "";
  while (i < rest.length) {
    const wsStart = i;
    while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
    if (i >= rest.length || rest[i] === "/") {
      kept += rest.slice(wsStart);
      break;
    }
    const attrStart = i;
    while (i < rest.length && /[^\s=/]/.test(rest[i]!)) i += 1;
    const attr = rest.slice(attrStart, i);
    while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
    if (rest[i] === "=") {
      i += 1;
      while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
      const quote = rest[i];
      if (quote === '"' || quote === "'") {
        const closeQuote = rest.indexOf(quote, i + 1);
        i = closeQuote < 0 ? rest.length : closeQuote + 1;
      } else {
        while (i < rest.length && !/\s/.test(rest[i]!)) i += 1;
      }
    }
    if (!isEventHandler(attr)) kept += rest.slice(wsStart, i);
  }
  return nameMatch[1]! + kept;
}

function stripUnsafeHtml(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf("<", i);
    if (open < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, open);
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) {
        out += html.slice(open);
        break;
      }
      out += html.slice(open, end + 3);
      i = end + 3;
      continue;
    }
    if (html.startsWith("<!", open) || html.startsWith("<?", open)) {
      const end = tagEnd(html, open);
      if (end < 0) {
        out += html.slice(open);
        break;
      }
      out += html.slice(open, end);
      i = end;
      continue;
    }
    const nested = nextTag(html, open);
    if (nested > open) {
      const name = elementName(html, open);
      if (DROPPED_ELEMENTS.has(name)) {
        i = matchingClose(html, nested, name);
        out += " ";
        continue;
      }
      out += `&lt;${html.slice(open + 1, nested)}`;
      i = nested;
      continue;
    }
    const tag = tagAt(html, open);
    if (!tag) {
      out += "&lt;";
      i = open + 1;
      continue;
    }
    if (DROPPED_ELEMENTS.has(tag.name)) {
      i = tag.closing || tag.selfClosing ? tag.end : matchingClose(html, tag.end, tag.name);
      out += " ";
      continue;
    }
    if (tag.closing) {
      out += html.slice(open, tag.end);
    } else {
      out += `<${cleanAttributes(html.slice(open + 1, tag.end - 1))}>`;
    }
    i = tag.end;
  }
  return out;
}

function removeUnsafeMarkup(html: string): string {
  let current = html;
  for (let pass = 0; pass < current.length; pass += 1) {
    const next = stripUnsafeHtml(current);
    if (next === current) return current;
    current = next;
  }
  return current.replace(/[<>]/g, "");
}

export function confluenceHtml(storage: string): string {
  const translated = storage
    .replace(/<ac:structured-macro\b[^>]*ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi, (_match, inner: string) => {
      const code = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(inner)?.[1] ?? "";
      return `<pre>${xmlEscape(code)}</pre>`;
    })
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, text: string) => xmlEscape(text))
    .replace(/<ri:(?:page|attachment|blog-post)\b[^>]*ri:(?:content-title|filename)="([^"]*)"[^>]*\/?>/gi, (_match, title: string) =>
      xmlEscape(decodeEntities(title)),
    )
    .replace(/<ri:user\b[^>]*\/?>/gi, "")
    .replace(/<\/?(?:ac|ri):[^>]*>/gi, " ");
  return removeUnsafeMarkup(translated);
}

function richText(value: unknown): string {
  return listOf(value)
    .map((part) => {
      const plain = textOf(part.plain_text) || textOf(recordOf(part.text).content);
      if (!plain) return "";
      const notes = recordOf(part.annotations);
      let text = notes.code === true ? `\`${plain}\`` : plain;
      if (notes.bold === true) text = `**${text}**`;
      if (notes.italic === true) text = `_${text}_`;
      if (notes.strikethrough === true) text = `~~${text}~~`;
      const href = textOf(part.href);
      return href && /^https?:\/\//.test(href) ? `[${text}](${href})` : text;
    })
    .join("");
}

function indent(text: string, depth: number): string {
  const pad = "  ".repeat(depth);
  return text
    .split("\n")
    .map((line) => (line ? pad + line : line))
    .join("\n");
}

function markdownCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function tableMarkdown(block: NotionBlock): string {
  const rows = block.children
    .filter((child) => child.type === "table_row")
    .map((row) => (Array.isArray(row.data.cells) ? row.data.cells.map(richText) : []));
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => markdownCell(cells[i] ?? "")).join(" | ")} |`;
  return [line(rows[0]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

function blockMarkdown(block: NotionBlock, depth: number, ordinal: number): string {
  const data = block.data;
  const text = richText(data.rich_text);
  const nested = () => blocksMarkdown(block.children, depth + 1);
  const withChildren = (head: string) => {
    const inner = block.children.length ? nested() : "";
    return inner ? `${head}\n${inner}` : head;
  };
  switch (block.type) {
    case "paragraph":
      return withChildren(text);
    case "heading_1":
      return withChildren(`# ${text}`);
    case "heading_2":
      return withChildren(`## ${text}`);
    case "heading_3":
      return withChildren(`### ${text}`);
    case "bulleted_list_item":
      return withChildren(`- ${text}`);
    case "numbered_list_item":
      return withChildren(`${ordinal}. ${text}`);
    case "to_do":
      return withChildren(`- [${data.checked === true ? "x" : " "}] ${text}`);
    case "toggle":
      return withChildren(`- ${text}`);
    case "quote":
      return withChildren(
        text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n"),
      );
    case "callout": {
      const icon = textOf(recordOf(data.icon).emoji);
      return withChildren(`> ${icon ? `${icon} ` : ""}${text}`);
    }
    case "code": {
      const language = textOf(data.language).replace(/[^\w+#-]/g, "");
      return `\`\`\`${language}\n${listOf(data.rich_text)
        .map((part) => textOf(part.plain_text))
        .join("")}\n\`\`\``;
    }
    case "equation":
      return `$$${textOf(data.expression)}$$`;
    case "divider":
      return "---";
    case "child_page":
      return `## ${textOf(data.title)}`;
    case "child_database":
      return `## ${textOf(data.title)}`;
    case "table":
      return tableMarkdown(block);
    case "image":
    case "file":
    case "pdf":
    case "video":
    case "bookmark":
    case "embed":
    case "link_preview": {
      const caption = richText(data.caption);
      const url = textOf(data.url) || textOf(recordOf(data.external).url);
      return [caption, url && /^https?:\/\//.test(url) && block.type !== "file" ? `<${url}>` : ""].filter(Boolean).join(" ");
    }
    case "column_list":
    case "column":
    case "synced_block":
    case "template":
      return blocksMarkdown(block.children, depth);
    default:
      return text ? withChildren(text) : block.children.length ? blocksMarkdown(block.children, depth) : "";
  }
}

export function blocksMarkdown(blocks: NotionBlock[], depth = 0): string {
  const out: string[] = [];
  let ordinal = 0;
  for (const block of blocks) {
    ordinal = block.type === "numbered_list_item" ? ordinal + 1 : 0;
    const rendered = blockMarkdown(block, depth, ordinal);
    if (!rendered) continue;
    const listy = ["bulleted_list_item", "numbered_list_item", "to_do", "toggle"].includes(block.type);
    out.push(depth && listy ? indent(rendered, 1) : rendered);
  }
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n");
}

export function notionMarkdown(title: string, blocks: NotionBlock[]): string {
  const body = blocksMarkdown(blocks);
  return `# ${title || "Untitled"}\n\n${body}\n`;
}
