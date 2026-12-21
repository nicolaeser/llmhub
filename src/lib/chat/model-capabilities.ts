export type ChatModelCapabilities = { vision: boolean | null; tools: boolean | null; reasoning: boolean | null };

type Rule = readonly [RegExp, boolean];

const O_SERIES = String.raw`(?:^|[^a-z0-9])o[134](?:-|$)`;
const CLAUDE_MODERN = String.raw`claude-(?:opus|sonnet|haiku|fable)-[4-9]|claude-[4-9]`;

const VISION: readonly Rule[] = [
  [/gpt-3\.5|o1-mini|o1-preview|o3-mini|deepseek-(?:chat|reasoner|r1|v3|coder)|gpt-oss|codestral|embed|whisper|tts|rerank/, false],
  [
    new RegExp(
      `gpt-4o|gpt-4\\.1|gpt-4-turbo|gpt-4-vision|gpt-5|${O_SERIES}|claude-3|${CLAUDE_MODERN}|gemini|pixtral|llava|vision|-vl(?:-|$)|llama-4|grok-4`,
    ),
    true,
  ],
];

const TOOLS: readonly Rule[] = [
  [/o1-mini|o1-preview|embed|whisper|tts|rerank/, false],
  [/instruct$/, false],
  [
    new RegExp(
      `gpt-3\\.5-turbo|gpt-4|gpt-5|${O_SERIES}|claude|gemini|mistral-(?:large|medium|small)|qwen|deepseek-(?:chat|v3)|grok|llama-3\\.[1-3]|llama-4|gpt-oss|command-r|kimi|glm-4`,
    ),
    true,
  ],
];

const REASONING: readonly Rule[] = [
  [
    /gpt-3\.5|gpt-4o|gpt-4\.1|gpt-4-|gpt-5-chat|claude-3-5|claude-3-(?:opus|sonnet|haiku)|gemini-1|gemini-2\.0|deepseek-(?:chat|v3)|embed/,
    false,
  ],
  [
    new RegExp(
      `${O_SERIES}|gpt-5|deepseek-(?:r1|reasoner)|claude-3-7|${CLAUDE_MODERN}|gemini-(?:2\\.5|[3-9])|qwq|qwen3|grok-(?:3-mini|4)|gpt-oss|magistral|thinking|reasoner`,
    ),
    true,
  ],
];

function folded(name: string): string {
  return name.trim().toLowerCase().replace(/_/g, "-");
}

function verdict(rules: readonly Rule[], name: string): boolean | null {
  for (const [pattern, value] of rules) if (pattern.test(name)) return value;
  return null;
}

function combined(rules: readonly Rule[], names: readonly string[]): boolean | null {
  const found = new Set(
    names
      .map(folded)
      .filter(Boolean)
      .map((name) => verdict(rules, name))
      .filter((value) => value !== null),
  );
  return found.size === 1 ? [...found][0]! : null;
}

export function chatModelCapabilities(names: readonly string[]): ChatModelCapabilities {
  return { vision: combined(VISION, names), tools: combined(TOOLS, names), reasoning: combined(REASONING, names) };
}

export const CHAT_LEARNED_LIMIT_TTL_MS = 10 * 60_000;
const LEARNED_KEY = Symbol.for("llmhub.chat.learned-limits");
const LEARNED_MAX = 1_000;

export type ChatModelLimit = "tools" | "files" | "vision";

function learnedLimits(): Map<string, number> {
  const g = globalThis as unknown as Record<symbol, Map<string, number>>;
  g[LEARNED_KEY] ??= new Map();
  return g[LEARNED_KEY];
}

function limitKey(alias: string, limit: ChatModelLimit): string {
  return `${limit}\u0000${alias}`;
}

export function noteModelLimit(alias: string, limit: ChatModelLimit, now = Date.now()): void {
  const limits = learnedLimits();
  const key = limitKey(alias, limit);
  limits.delete(key);
  limits.set(key, now + CHAT_LEARNED_LIMIT_TTL_MS);
  while (limits.size > LEARNED_MAX) {
    const oldest = limits.keys().next().value;
    if (oldest === undefined) break;
    limits.delete(oldest);
  }
}

export function knownModelLimit(alias: string, limit: ChatModelLimit, now = Date.now()): boolean {
  const key = limitKey(alias, limit);
  const until = learnedLimits().get(key);
  if (until === undefined) return false;
  if (until > now) return true;
  learnedLimits().delete(key);
  return false;
}

export function forgetModelLimits(): void {
  learnedLimits().clear();
}
