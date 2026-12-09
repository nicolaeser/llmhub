export type MarkdownFormat = "heading" | "bold" | "italic" | "code" | "link" | "quote" | "bullets" | "numbers";

export const MARKDOWN_FORMATS = [
  "heading",
  "bold",
  "italic",
  "code",
  "link",
  "quote",
  "bullets",
  "numbers",
] as const satisfies readonly MarkdownFormat[];

export type FormattedText = { text: string; start: number; end: number };

const WRAPS: Partial<Record<MarkdownFormat, string>> = { bold: "**", italic: "_", code: "`" };

function lineStart(text: string, at: number): number {
  return text.lastIndexOf("\n", Math.max(0, at - 1)) + 1;
}

function prefixLines(text: string, start: number, end: number, prefix: (index: number) => string): FormattedText {
  const from = lineStart(text, start);
  const block = text.slice(from, end);
  const lines = block.split("\n");
  const next = lines.map((line, index) => `${prefix(index)}${line}`).join("\n");
  return { text: text.slice(0, from) + next + text.slice(end), start: from, end: from + next.length };
}

export function applyMarkdownFormat(text: string, start: number, end: number, format: MarkdownFormat): FormattedText {
  const from = Math.max(0, Math.min(start, end, text.length));
  const to = Math.min(text.length, Math.max(start, end));
  const selected = text.slice(from, to);
  const wrap = WRAPS[format];
  if (wrap) {
    const next = `${wrap}${selected}${wrap}`;
    return {
      text: text.slice(0, from) + next + text.slice(to),
      start: from + wrap.length,
      end: from + wrap.length + selected.length,
    };
  }
  if (format === "link") {
    const label = selected || "link";
    const next = `[${label}](https://)`;
    const urlStart = from + label.length + 3;
    return { text: text.slice(0, from) + next + text.slice(to), start: urlStart, end: urlStart + "https://".length };
  }
  if (format === "heading") return prefixLines(text, from, to, () => "## ");
  if (format === "quote") return prefixLines(text, from, to, () => "> ");
  if (format === "bullets") return prefixLines(text, from, to, () => "- ");
  return prefixLines(text, from, to, (index) => `${index + 1}. `);
}
