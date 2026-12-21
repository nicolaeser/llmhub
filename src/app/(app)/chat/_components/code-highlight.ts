import type { ElementContent, Root } from "hast";
import { common, createLowlight } from "lowlight";
import { parseJsonOrNull } from "@/lib/utils/json";

export type CodeTone = "accent" | "success" | "warning" | "danger" | "muted" | "foreground";

export type CodeToken = { text: string; tone: CodeTone | null };

export const CODE_TONE_CLASS: Record<CodeTone, string> = {
  accent: "text-accent",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  muted: "text-muted",
  foreground: "text-foreground",
};

export const HIGHLIGHT_MAX_CHARS = 60_000;

const SCOPE_TONES: Record<string, CodeTone> = {
  keyword: "accent",
  built_in: "accent",
  type: "accent",
  literal: "accent",
  "selector-tag": "accent",
  name: "accent",
  section: "accent",
  attr: "accent",
  attribute: "accent",
  property: "accent",
  string: "success",
  regexp: "success",
  char: "success",
  symbol: "success",
  addition: "success",
  "selector-attr": "success",
  "selector-pseudo": "success",
  link: "success",
  number: "warning",
  "selector-class": "warning",
  "selector-id": "warning",
  variable: "warning",
  "template-variable": "warning",
  bullet: "warning",
  deletion: "danger",
  comment: "muted",
  quote: "muted",
  doctag: "muted",
  meta: "muted",
  punctuation: "muted",
  tag: "muted",
  title: "foreground",
  params: "foreground",
  subst: "foreground",
  emphasis: "foreground",
  strong: "foreground",
};

const ALIASES: Record<string, string> = {
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ndjson: "json",
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  zsh: "bash",
  sh: "bash",
  console: "shell",
  shellsession: "shell",
  yml: "yaml",
  py: "python",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  golang: "go",
  htm: "xml",
  svg: "xml",
  vue: "xml",
  md: "markdown",
  postgres: "sql",
  postgresql: "sql",
  psql: "sql",
  mysql: "sql",
  sqlite: "sql",
  toml: "ini",
  env: "bash",
  dotenv: "bash",
  patch: "diff",
};

const PLAIN = new Set(["", "text", "txt", "plain", "plaintext", "output", "log", "none"]);

const lowlight = createLowlight(common);

export function languageOf(info: string | null | undefined): string | null {
  const word =
    (info ?? "")
      .trim()
      .split(/[\s{]/)[0]
      ?.toLowerCase()
      .replace(/^language-/, "") ?? "";
  if (PLAIN.has(word)) return null;
  const name = ALIASES[word] ?? word;
  return lowlight.registered(name) ? name : null;
}

export function looksLikeJson(code: string): boolean {
  const text = code.trim();
  if (text.length < 2) return false;
  const pair = `${text[0]}${text[text.length - 1]}`;
  if (pair !== "{}" && pair !== "[]") return false;
  return parseJsonOrNull(text) !== null;
}

export function toneOf(classNames: readonly string[]): CodeTone | null {
  for (const name of classNames) {
    if (!name.startsWith("hljs-")) continue;
    const scope = name.slice(5);
    const tone = SCOPE_TONES[scope] ?? SCOPE_TONES[scope.split(".")[0]];
    if (tone) return tone;
  }
  return null;
}

function classList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/\s+/);
  return [];
}

function collect(nodes: readonly ElementContent[], tone: CodeTone | null, out: CodeToken[]) {
  for (const node of nodes) {
    if (node.type === "text") {
      const last = out[out.length - 1];
      if (last && last.tone === tone) last.text += node.value;
      else out.push({ text: node.value, tone });
    } else if (node.type === "element") {
      collect(node.children, toneOf(classList(node.properties.className)) ?? tone, out);
    }
  }
}

export function tokensOf(tree: Root): CodeToken[] {
  const out: CodeToken[] = [];
  collect(
    tree.children.filter((node): node is ElementContent => node.type !== "doctype"),
    null,
    out,
  );
  return out;
}

export function highlightCode(language: string | null, code: string): CodeToken[] {
  if (!language || !code || code.length > HIGHLIGHT_MAX_CHARS || !lowlight.registered(language)) {
    return [{ text: code, tone: null }];
  }
  return tokensOf(lowlight.highlight(language, code));
}
