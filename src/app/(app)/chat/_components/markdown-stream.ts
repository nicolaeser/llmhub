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
  if (endsWithNewline) return text;
  const last = lines[lines.length - 1] ?? "";
  if (PARTIAL_FENCE.test(last)) return lines.slice(0, -1).join("\n").trimEnd();
  return `${text}${closeInline(last)}`;
}
