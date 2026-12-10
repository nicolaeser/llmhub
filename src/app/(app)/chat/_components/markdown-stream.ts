const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PARTIAL_FENCE = /^ {0,3}(`{1,2}|~{1,2})$/;

type Fence = { char: string; length: number };

function openFenceAtEnd(lines: readonly string[]): Fence | null {
  let open: Fence | null = null;
  for (const line of lines) {
    const match = FENCE.exec(line);
    if (!match) continue;
    const run = match[1];
    const char = run[0];
    if (!open) {
      if (char === "`" && match[2].includes("`")) continue;
      open = { char, length: run.length };
    } else if (char === open.char && run.length >= open.length && !match[2].trim()) {
      open = null;
    }
  }
  return open;
}

function lastBlockStart(lines: readonly string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].trim()) return index + 1;
  }
  return 0;
}

function closeInline(line: string): string {
  const singleTicks = (line.match(/`+/g) ?? []).filter((run) => run.length === 1).length;
  if (singleTicks % 2 === 1) return "`";
  const plain = line.replace(/(`+)[^`]*?\1/g, "");
  if ((plain.split("**").length - 1) % 2 === 0) return "";
  const tail = plain.slice(plain.lastIndexOf("**") + 2);
  return tail && !/^\s/.test(tail) && !/\s$/.test(tail) ? "**" : "";
}

function closeMath(block: string): string {
  if (!block.includes("\\[") && !block.includes("\\(") && !block.includes("$$")) return "";
  const plain = block.replace(/(`+)[\s\S]*?\1/g, "");
  const bracket = plain.lastIndexOf("\\[");
  if (bracket !== -1 && !plain.includes("\\]", bracket)) return "\\]";
  const paren = plain.lastIndexOf("\\(");
  if (paren !== -1 && !plain.includes("\\)", paren)) return "\\)";
  return (plain.split("$$").length - 1) % 2 === 1 ? "$$" : "";
}

const MATH =
  /(`+)[\s\S]*?\1|(?<!\\)\$\$((?:(?!\n[ \t]*\n)[^$])+?)\$\$|(?<!\\)\\\[((?:(?!\n[ \t]*\n)[\s\S])+?)\\\]|(?<!\\)\\\(((?:(?!\n[ \t]*\n)[\s\S])+?)\\\)|(?<![\\$\w])\$(?=\S)([^\n$`]*?[^\s\\$`])\$(?![\d$\w])/g;

function codeSpan(content: string): string {
  const body = content.trim().replace(/\s*\n\s*/g, " ");
  if (!body) return content;
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = body.startsWith("`") || body.endsWith("`") ? " " : "";
  return `${fence}${pad}${body}${pad}${fence}`;
}

function protectProse(text: string): string {
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) return text;
  return text.replace(MATH, (match, ticks?: string, block?: string, bracket?: string, paren?: string, inline?: string) => {
    if (ticks) return match;
    const content = block ?? bracket ?? paren ?? inline;
    return content === undefined ? match : codeSpan(content);
  });
}

export function protectMath(text: string): string {
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) return text;
  const out: string[] = [];
  let prose: string[] = [];
  let open: Fence | null = null;
  const flush = () => {
    if (prose.length) out.push(protectProse(prose.join("\n")));
    prose = [];
  };
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    if (open) {
      out.push(line);
      if (match && match[1][0] === open.char && match[1].length >= open.length && !match[2].trim()) open = null;
    } else if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
      flush();
      open = { char: match[1][0], length: match[1].length };
      out.push(line);
    } else {
      prose.push(line);
    }
  }
  flush();
  return out.join("\n");
}

export function webHref(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const url = new URL(href.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function repairStreamingMarkdown(text: string): string {
  if (!text) return text;
  const endsWithNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (endsWithNewline) lines.pop();
  const fence = openFenceAtEnd(lines);
  if (fence) return `${text}${endsWithNewline ? "" : "\n"}${fence.char.repeat(fence.length)}`;
  const start = lastBlockStart(lines);
  const block = lines.slice(start);
  if (block[0]?.trim().startsWith("|")) {
    const delimiterDone = block.length > 2 || (block.length === 2 && endsWithNewline);
    if (!delimiterDone) return lines.slice(0, start).join("\n").trimEnd();
  }
  const math = closeMath(block.join("\n"));
  if (math) return `${text}${math}`;
  if (endsWithNewline) return text;
  const last = lines[lines.length - 1] ?? "";
  if (PARTIAL_FENCE.test(last)) return lines.slice(0, -1).join("\n").trimEnd();
  return `${text}${closeInline(last)}`;
}
