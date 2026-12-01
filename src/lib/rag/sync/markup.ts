import { decodeEntities } from "@/lib/rag/extract";
import { listOf, recordOf, textOf } from "@/lib/rag/sync/files";
import { xmlEscape } from "@/lib/rag/sync/xml";

export type NotionBlock = { type: string; data: Record<string, unknown>; children: NotionBlock[] };

export function htmlDocument(title: string, body: string): string {
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${xmlEscape(title)}</title></head><body><h1>${xmlEscape(title)}</h1>\n${body}\n</body></html>\n`;
}

export function confluenceHtml(storage: string): string {
  return storage
    .replace(/<ac:structured-macro\b[^>]*ac:name="code"[^>]*>([\s\S]*?)<\/ac:structured-macro>/gi, (_match, inner: string) => {
      const code = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(inner)?.[1] ?? "";
      return `<pre>${xmlEscape(code)}</pre>`;
    })
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, text: string) => xmlEscape(text))
    .replace(/<ri:(?:page|attachment|blog-post)\b[^>]*ri:(?:content-title|filename)="([^"]*)"[^>]*\/?>/gi, (_match, title: string) => xmlEscape(decodeEntities(title)))
    .replace(/<ri:user\b[^>]*\/?>/gi, "")
    .replace(/<\/?(?:ac|ri):[^>]*>/gi, " ")
    .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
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

function tableMarkdown(block: NotionBlock): string {
  const rows = block.children
    .filter((child) => child.type === "table_row")
    .map((row) => (Array.isArray(row.data.cells) ? row.data.cells.map(richText) : []));
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => (cells[i] ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`;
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
      return withChildren(text.split("\n").map((line) => `> ${line}`).join("\n"));
    case "callout": {
      const icon = textOf(recordOf(data.icon).emoji);
      return withChildren(`> ${icon ? `${icon} ` : ""}${text}`);
    }
    case "code": {
      const language = textOf(data.language).replace(/[^\w+#-]/g, "");
      return `\`\`\`${language}\n${listOf(data.rich_text).map((part) => textOf(part.plain_text)).join("")}\n\`\`\``;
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
