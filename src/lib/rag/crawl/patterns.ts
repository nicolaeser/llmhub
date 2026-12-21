import type { CrawlPattern, CrawlPatternError, CrawlPatternVerdict, CrawlUrlVerdict } from "@/types/knowledge-crawl";

export const MAX_PATTERN_LENGTH = 200;
export const MAX_PATTERNS = 20;
export const MAX_MATCH_URL_LENGTH = 2000;

const MAX_STATES = 4000;
const MAX_REPEAT = 1000;

type CharTest = (code: number) => boolean;
type AssertKind = "start" | "end" | "word" | "not_word";

type RegexNode =
  | { type: "char"; test: CharTest }
  | { type: "concat"; items: RegexNode[] }
  | { type: "alternate"; items: RegexNode[] }
  | { type: "repeat"; node: RegexNode; min: number; max: number }
  | { type: "assert"; kind: AssertKind }
  | { type: "empty" };

type NfaState =
  | { kind: "char"; test: CharTest; out: number }
  | { kind: "split"; out: number; alt: number }
  | { kind: "assert"; assert: AssertKind; out: number }
  | { kind: "match" };

type Nfa = { states: NfaState[]; start: number };

type GlobToken = { kind: "star" } | { kind: "any" } | { kind: "literal"; code: number };

export type UrlMatcher = (url: string) => boolean;

class PatternError extends Error {
  constructor(readonly reason: CrawlPatternError) {
    super(reason);
  }
}

const isDigit: CharTest = (code) => code >= 48 && code <= 57;
const isWord: CharTest = (code) => isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
const SPACE_CODES = new Set([9, 10, 11, 12, 13, 32, 160, 5760, 8232, 8233, 8239, 8287, 12288, 65279]);
const isSpace: CharTest = (code) => SPACE_CODES.has(code) || (code >= 8192 && code <= 8202);
const isLineEnd: CharTest = (code) => code === 10 || code === 13 || code === 8232 || code === 8233;
const anyButLineEnd: CharTest = (code) => !isLineEnd(code);
const not =
  (test: CharTest): CharTest =>
  (code) =>
    !test(code);
const exactly =
  (value: number): CharTest =>
  (code) =>
    code === value;

const CLASS_ESCAPES: Record<string, CharTest> = {
  d: isDigit,
  D: not(isDigit),
  w: isWord,
  W: not(isWord),
  s: isSpace,
  S: not(isSpace),
};

const CONTROL_ESCAPES: Record<string, number> = { t: 9, n: 10, v: 11, f: 12, r: 13 };

class RegexParser {
  private at = 0;

  constructor(private readonly source: string) {}

  parse(): RegexNode {
    const node = this.alternation();
    if (this.at < this.source.length) throw new PatternError("syntax");
    return node;
  }

  private peek(): string {
    return this.source[this.at] ?? "";
  }

  private alternation(): RegexNode {
    const items = [this.sequence()];
    while (this.peek() === "|") {
      this.at += 1;
      items.push(this.sequence());
    }
    return items.length === 1 ? items[0]! : { type: "alternate", items };
  }

  private sequence(): RegexNode {
    const items: RegexNode[] = [];
    while (this.at < this.source.length && this.peek() !== "|" && this.peek() !== ")") items.push(this.quantified());
    if (!items.length) return { type: "empty" };
    return items.length === 1 ? items[0]! : { type: "concat", items };
  }

  private number(): number | null {
    const start = this.at;
    while (isDigit(this.source.charCodeAt(this.at))) this.at += 1;
    if (this.at === start) return null;
    const value = Number(this.source.slice(start, this.at));
    if (value > MAX_REPEAT) throw new PatternError("too_complex");
    return value;
  }

  private bounds(): { min: number; max: number } | null {
    const char = this.peek();
    if (char === "*") return ((this.at += 1), { min: 0, max: Infinity });
    if (char === "+") return ((this.at += 1), { min: 1, max: Infinity });
    if (char === "?") return ((this.at += 1), { min: 0, max: 1 });
    if (char !== "{") return null;
    this.at += 1;
    const min = this.number();
    if (min === null) throw new PatternError("syntax");
    let max = min;
    if (this.peek() === ",") {
      this.at += 1;
      max = this.number() ?? Infinity;
    }
    if (this.peek() !== "}" || max < min) throw new PatternError("syntax");
    this.at += 1;
    return { min, max };
  }

  private quantified(): RegexNode {
    const node = this.atom();
    const bounds = this.bounds();
    if (!bounds) return node;
    if (node.type === "assert") throw new PatternError("syntax");
    if (this.peek() === "?") this.at += 1;
    if ("*+?{".includes(this.peek()) && this.peek()) throw new PatternError("syntax");
    return { type: "repeat", node, min: bounds.min, max: bounds.max };
  }

  private group(): RegexNode {
    this.at += 1;
    if (this.peek() === "?") {
      const next = this.source[this.at + 1] ?? "";
      const after = this.source[this.at + 2] ?? "";
      if (next === ":") this.at += 2;
      else if (next === "=" || next === "!" || (next === "<" && (after === "=" || after === "!"))) throw new PatternError("unsupported");
      else if (next === "<") {
        const close = this.source.indexOf(">", this.at + 2);
        const name = close < 0 ? "" : this.source.slice(this.at + 2, close);
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new PatternError("syntax");
        this.at = close + 1;
      } else throw new PatternError("syntax");
    }
    const node = this.alternation();
    if (this.peek() !== ")") throw new PatternError("syntax");
    this.at += 1;
    return node;
  }

  private hex(length: number): number {
    const digits = this.source.slice(this.at, this.at + length);
    if (digits.length !== length || !/^[0-9a-fA-F]+$/.test(digits)) throw new PatternError("syntax");
    this.at += length;
    return Number.parseInt(digits, 16);
  }

  private escapedCode(char: string, inClass: boolean): number {
    if (char in CONTROL_ESCAPES) return CONTROL_ESCAPES[char]!;
    if (char === "0" && !isDigit(this.source.charCodeAt(this.at))) return 0;
    if (inClass && char === "b") return 8;
    if (char === "x") return this.hex(2);
    if (char === "u") return this.hex(4);
    if (/^[1-9]$/.test(char) || char === "k") throw new PatternError("unsupported");
    if (/^[A-Za-z0-9]$/.test(char)) throw new PatternError("syntax");
    return char.charCodeAt(0);
  }

  private escape(): RegexNode {
    this.at += 1;
    const char = this.peek();
    if (!char) throw new PatternError("syntax");
    this.at += 1;
    if (char in CLASS_ESCAPES) return { type: "char", test: CLASS_ESCAPES[char]! };
    if (char === "b") return { type: "assert", kind: "word" };
    if (char === "B") return { type: "assert", kind: "not_word" };
    return { type: "char", test: exactly(this.escapedCode(char, false)) };
  }

  private classMember(): { test: CharTest; code: number | null } {
    const char = this.peek();
    this.at += 1;
    if (char !== "\\") return { test: exactly(char.charCodeAt(0)), code: char.charCodeAt(0) };
    const escaped = this.peek();
    if (!escaped) throw new PatternError("syntax");
    this.at += 1;
    if (escaped in CLASS_ESCAPES) return { test: CLASS_ESCAPES[escaped]!, code: null };
    const code = this.escapedCode(escaped, true);
    return { test: exactly(code), code };
  }

  private characterClass(): RegexNode {
    this.at += 1;
    const negated = this.peek() === "^";
    if (negated) this.at += 1;
    const tests: CharTest[] = [];
    while (this.peek() !== "]") {
      if (!this.peek()) throw new PatternError("syntax");
      const first = this.classMember();
      if (this.peek() === "-" && this.source[this.at + 1] && this.source[this.at + 1] !== "]") {
        this.at += 1;
        const last = this.classMember();
        if (first.code === null || last.code === null || last.code < first.code) throw new PatternError("syntax");
        const low = first.code;
        const high = last.code;
        tests.push((code) => code >= low && code <= high);
      } else tests.push(first.test);
    }
    this.at += 1;
    const member: CharTest = (code) => tests.some((test) => test(code));
    return { type: "char", test: negated ? not(member) : member };
  }

  private atom(): RegexNode {
    const char = this.peek();
    if (char === "(") return this.group();
    if (char === "[") return this.characterClass();
    if (char === "\\") return this.escape();
    this.at += 1;
    if (char === ".") return { type: "char", test: anyButLineEnd };
    if (char === "^") return { type: "assert", kind: "start" };
    if (char === "$") return { type: "assert", kind: "end" };
    if (char === "*" || char === "+" || char === "?" || char === "{" || char === ")") throw new PatternError("syntax");
    return { type: "char", test: exactly(char.charCodeAt(0)) };
  }
}

function compileNfa(root: RegexNode): Nfa {
  const states: NfaState[] = [];
  const push = (state: NfaState): number => {
    if (states.length >= MAX_STATES) throw new PatternError("too_complex");
    states.push(state);
    return states.length - 1;
  };
  const emit = (node: RegexNode, next: number): number => {
    switch (node.type) {
      case "empty":
        return next;
      case "char":
        return push({ kind: "char", test: node.test, out: next });
      case "assert":
        return push({ kind: "assert", assert: node.kind, out: next });
      case "concat":
        return node.items.reduceRight((after, item) => emit(item, after), next);
      case "alternate": {
        const starts = node.items.map((item) => emit(item, next));
        return starts.slice(0, -1).reduceRight((rest, start) => push({ kind: "split", out: start, alt: rest }), starts.at(-1)!);
      }
      case "repeat": {
        let entry = next;
        if (node.max === Infinity) {
          const loop = push({ kind: "split", out: -1, alt: next });
          (states[loop] as Extract<NfaState, { kind: "split" }>).out = emit(node.node, loop);
          entry = loop;
        } else {
          for (let copy = 0; copy < node.max - node.min; copy += 1) {
            entry = push({ kind: "split", out: emit(node.node, entry), alt: next });
          }
        }
        for (let copy = 0; copy < node.min; copy += 1) entry = emit(node.node, entry);
        return entry;
      }
    }
  };
  const match = push({ kind: "match" });
  return { states, start: emit(root, match) };
}

function assertHolds(kind: AssertKind, input: string, at: number): boolean {
  if (kind === "start") return at === 0;
  if (kind === "end") return at === input.length;
  const before = at > 0 && isWord(input.charCodeAt(at - 1));
  const after = at < input.length && isWord(input.charCodeAt(at));
  return kind === "word" ? before !== after : before === after;
}

function nfaSearch(nfa: Nfa, input: string): boolean {
  const marks = new Int32Array(nfa.states.length).fill(-1);
  let current: number[] = [];
  const found = { matched: false };
  const add = (list: number[], index: number, at: number) => {
    const stack = [index];
    while (stack.length) {
      const id = stack.pop()!;
      if (marks[id] === at) continue;
      marks[id] = at;
      const state = nfa.states[id]!;
      if (state.kind === "match") found.matched = true;
      else if (state.kind === "char") list.push(id);
      else if (state.kind === "split") stack.push(state.alt, state.out);
      else if (assertHolds(state.assert, input, at)) stack.push(state.out);
    }
  };
  for (let at = 0; at <= input.length; at += 1) {
    add(current, nfa.start, at);
    if (found.matched) return true;
    if (at === input.length) return false;
    const code = input.charCodeAt(at);
    const next: number[] = [];
    for (const id of current) {
      const state = nfa.states[id] as Extract<NfaState, { kind: "char" }>;
      if (state.test(code)) add(next, state.out, at + 1);
    }
    if (found.matched) return true;
    current = next;
  }
  return false;
}

function globTokens(value: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let at = 0; at < value.length; at += 1) {
    const char = value[at]!;
    if (char === "\\" && at + 1 < value.length) {
      at += 1;
      tokens.push({ kind: "literal", code: value.charCodeAt(at) });
    } else if (char === "*") {
      if (tokens.at(-1)?.kind !== "star") tokens.push({ kind: "star" });
    } else if (char === "?") tokens.push({ kind: "any" });
    else tokens.push({ kind: "literal", code: value.charCodeAt(at) });
  }
  return tokens;
}

function globMatches(tokens: GlobToken[], text: string): boolean {
  let token = 0;
  let at = 0;
  let starToken = -1;
  let starAt = 0;
  while (at < text.length) {
    const current = tokens[token];
    if (current && (current.kind === "any" || (current.kind === "literal" && current.code === text.charCodeAt(at)))) {
      token += 1;
      at += 1;
    } else if (current?.kind === "star") {
      starToken = token;
      starAt = at;
      token += 1;
    } else if (starToken >= 0) {
      token = starToken + 1;
      starAt += 1;
      at = starAt;
    } else return false;
  }
  while (tokens[token]?.kind === "star") token += 1;
  return token === tokens.length;
}

function pathSubject(url: string): string {
  if (!URL.canParse(url)) return url;
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

function checkedValue(pattern: CrawlPattern): string {
  const value = pattern.value.trim();
  if (!value) throw new PatternError("empty");
  if (value.length > MAX_PATTERN_LENGTH) throw new PatternError("too_long");
  return value;
}

export function compilePattern(pattern: CrawlPattern): UrlMatcher {
  const value = checkedValue(pattern);
  if (pattern.type === "glob") {
    const tokens = globTokens(value);
    const onPath = value.startsWith("/");
    return (url) => url.length <= MAX_MATCH_URL_LENGTH && globMatches(tokens, onPath ? pathSubject(url) : url);
  }
  const nfa = compileNfa(new RegexParser(value).parse());
  return (url) => url.length <= MAX_MATCH_URL_LENGTH && nfaSearch(nfa, url);
}

export function patternVerdict(pattern: CrawlPattern): CrawlPatternVerdict {
  try {
    compilePattern(pattern);
    return { ok: true };
  } catch (err) {
    if (err instanceof PatternError) return { ok: false, error: err.reason };
    throw err;
  }
}

export function urlFilter(include: CrawlPattern[], exclude: CrawlPattern[]): (url: string) => CrawlUrlVerdict {
  const includes = include.map(compilePattern);
  const excludes = exclude.map(compilePattern);
  return (url) => {
    if (url.length > MAX_MATCH_URL_LENGTH) return "invalid";
    if (excludes.some((matches) => matches(url))) return "excluded";
    if (includes.length && !includes.some((matches) => matches(url))) return "not_included";
    return "included";
  };
}
