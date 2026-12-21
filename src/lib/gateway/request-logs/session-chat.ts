import { asRecord } from "@/lib/gateway/core";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { LogChatRequest, LogChatThread, LogChatThreadParent, LogChatTurn, TranscriptEntry } from "@/types/logs";

const ANCHOR_CHARS = 200;
const ENTRY_CHARS = 20_000;
const TITLE_CHARS = 80;
const PROMPT_MATCH_MIN = 16;
const PROMPT_MATCH_PREFIX = 120;
const SUBAGENT_PROMPT_KEYS = ["prompt", "task", "brief", "message", "instructions", "input", "query"] as const;
const SYSTEM_ROLES = new Set(["system", "developer"]);
const SUBAGENT_TOOL = /task|agent|subagent|spawn|delegate/i;
const HELPER_TASK =
  /\b(?:write|generate|create|suggest|give|choose|pick|make)\s+(?:me\s+|us\s+)?(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,4}?(?:title|summary)\b/i;
const SUMMARY_OF_CHAT =
  /\b(?:summarize|summarise|summarizing|summarising)\b(?:\s+\w+){0,8}\s+(?:conversation|session|chat|dialogue|dialog|transcript|history|above)\b/i;
const COMPACT_CHAT =
  /\b(?:compact(?:ion|ing)?|compress(?:ion|ing)?)\b(?:\s+\w+){0,8}\s+(?:conversation|session|context|history|transcript|chat)\b|\b(?:conversation|context|history)\s+(?:compaction|compression)\b/i;
const TITLE_OF_CHAT =
  /\b(?:conversation|session|chat)\s+title\b|\btitle\s+(?:for|of|this|the)\s+(?:this\s+|the\s+)?(?:conversation|session|chat)\b/i;
const SHORT_HELPER = /\b(?:title|summary|summarize|summarise|compaction|compact)\b/i;

export type ChatSource = {
  request: Omit<LogChatRequest, "resent" | "repeated">;
  input: TranscriptEntry[];
  output: TranscriptEntry[];
};

type ThreadState = {
  thread: LogChatThread;
  anchor: string;
  inputLength: number;
  output: TranscriptEntry[];
};

type CallSite = {
  threadId: string;
  requestId: string;
  callId: string;
  name: string;
  text: string;
  seq: number;
};

type UserSite = {
  threadId: string;
  text: string;
  seq: number;
};

function isSystem(entry: TranscriptEntry): boolean {
  return SYSTEM_ROLES.has(entry.role);
}

function sameAttachment(a: TranscriptEntry, b: TranscriptEntry): boolean {
  return !a.attachment || !b.attachment || a.attachment.id === b.attachment.id;
}

function sameEntry(a: TranscriptEntry, b: TranscriptEntry): boolean {
  if (a.role !== b.role || a.kind !== b.kind || !sameAttachment(a, b)) return false;
  if (a.callId && b.callId) return a.callId === b.callId;
  return (a.name ?? "") === (b.name ?? "") && a.text.trim() === b.text.trim();
}

function head(entry: TranscriptEntry | undefined): string {
  return entry ? `${entry.role}\u0000${entry.kind}\u0000${entry.text.slice(0, ANCHOR_CHARS)}` : "";
}

function anchorOf(input: TranscriptEntry[]): string {
  const system = input.find(isSystem);
  const first = input.find((entry) => !isSystem(entry));
  return `${head(system)}\u0001${head(first)}`;
}

function clipped(entry: TranscriptEntry): TranscriptEntry {
  if (entry.text.length <= ENTRY_CHARS) return entry;
  return { ...entry, text: `${entry.text.slice(0, ENTRY_CHARS)}… [+${entry.text.length - ENTRY_CHARS} chars]` };
}

function clipTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= TITLE_CHARS) return flat;
  return `${flat.slice(0, TITLE_CHARS - 1)}…`;
}

function threadStats(turns: LogChatTurn[]): LogChatThread["stats"] {
  const first = turns[0]?.request;
  const last = turns[turns.length - 1]?.request;
  return {
    requests: turns.length,
    errors: turns.filter((turn) => turn.request.status >= 400 && turn.request.status !== 499).length,
    cost: turns.reduce((sum, turn) => sum + turn.request.cost, 0),
    promptTokens: turns.reduce((sum, turn) => sum + turn.request.promptTokens, 0),
    completionTokens: turns.reduce((sum, turn) => sum + turn.request.completionTokens, 0),
    startedAt: first?.createdAt ?? "",
    endedAt: last?.createdAt ?? "",
  };
}

function echoedLength(tail: TranscriptEntry[], previous: TranscriptEntry[]): number {
  let at = 0;
  for (const entry of previous) {
    if (entry.kind === "reasoning") continue;
    while (tail[at]?.kind === "reasoning") at++;
    const candidate = tail[at];
    if (!candidate || !sameEntry(candidate, entry)) break;
    at++;
  }
  return at;
}

function containsToken(text: string, token: string): boolean {
  if (token.length < 2) return false;
  let from = 0;
  while (from <= text.length - token.length) {
    const at = text.indexOf(token, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : text[at - 1]!;
    const after = at + token.length >= text.length ? "" : text[at + token.length]!;
    if (!/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after)) return true;
    from = at + token.length;
  }
  return false;
}

function helperSignal(text: string): boolean {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return false;
  const headText = flat.slice(0, 400);
  if (HELPER_TASK.test(headText) || SUMMARY_OF_CHAT.test(headText) || COMPACT_CHAT.test(headText) || TITLE_OF_CHAT.test(headText)) {
    return true;
  }
  return flat.length <= 120 && SHORT_HELPER.test(flat);
}

function firstUserText(thread: LogChatThread): string {
  for (const turn of thread.turns) {
    for (const entry of turn.input) {
      if (entry.role === "user" && entry.kind === "text" && entry.text.trim()) return entry.text;
    }
  }
  return "";
}

function isHelperTask(thread: LogChatThread): boolean {
  const system = thread.system
    .map((entry) => entry.text)
    .join("\n")
    .trim();
  if (helperSignal(system)) return true;
  if (system.length > 240) return false;
  return helperSignal(firstUserText(thread));
}

function normalizedText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function subagentPrompts(callText: string): string[] {
  const parsed = asRecord(parseJsonOrNull(callText));
  if (!parsed) return [];
  const prompts: string[] = [];
  for (const key of SUBAGENT_PROMPT_KEYS) {
    const value = parsed[key];
    if (typeof value !== "string") continue;
    const flat = normalizedText(value);
    if (flat.length >= PROMPT_MATCH_MIN) prompts.push(flat);
  }
  return prompts;
}

function promptMatchesUser(prompt: string, user: string): boolean {
  if (prompt.length < PROMPT_MATCH_MIN || user.length < PROMPT_MATCH_MIN) return false;
  if (user === prompt) return true;
  const promptHead = prompt.slice(0, PROMPT_MATCH_PREFIX);
  const userHead = user.slice(0, PROMPT_MATCH_PREFIX);
  return user.startsWith(promptHead) || prompt.startsWith(userHead);
}

function timeline(threads: LogChatThread[], orderOf: Map<string, number>): { calls: CallSite[]; users: UserSite[]; start: Map<string, number> } {
  const calls: CallSite[] = [];
  const users: UserSite[] = [];
  const start = new Map<string, number>();
  const turns = threads.flatMap((thread) => thread.turns.map((turn) => ({ thread, turn, order: orderOf.get(turn.request.id) ?? 0 })));
  turns.sort((a, b) => a.order - b.order);
  let seq = 0;
  for (const { thread, turn } of turns) {
    if (!start.has(thread.id)) start.set(thread.id, seq);
    const entries = [...turn.input, ...turn.output];
    if (!entries.length) seq += 1;
    for (const entry of entries) {
      const here = seq++;
      if (entry.kind === "tool_call") {
        calls.push({
          threadId: thread.id,
          requestId: turn.request.id,
          callId: entry.callId ?? "",
          name: entry.name ?? "",
          text: entry.text,
          seq: here,
        });
      } else if (entry.role === "user" && entry.kind === "text" && entry.text) {
        users.push({ threadId: thread.id, text: entry.text, seq: here });
      }
    }
  }
  return { calls, users, start };
}

function precedingCall(calls: CallSite[], message: UserSite): CallSite | undefined {
  let best: CallSite | undefined;
  for (const call of calls) {
    if (call.threadId !== message.threadId || call.seq >= message.seq) continue;
    if (!best || call.seq > best.seq) best = call;
  }
  return best;
}

function parentToolName(parent: LogChatThreadParent | null, calls: CallSite[]): string {
  if (!parent) return "";
  const matches = calls.filter((call) => call.threadId === parent.threadId && call.requestId === parent.requestId);
  const exact = parent.callId ? matches.find((call) => call.callId === parent.callId) : matches[0];
  return exact?.name ?? "";
}

function threadTitle(thread: LogChatThread, parent: LogChatThreadParent | null, calls: CallSite[]): string {
  const user = firstUserText(thread);
  if (user.trim()) return clipTitle(user);
  const named = parentToolName(parent, calls);
  if (named) return clipTitle(named);
  for (const turn of thread.turns) {
    for (const entry of [...turn.input, ...turn.output]) {
      if (entry.kind === "tool_call" && entry.name) return clipTitle(entry.name);
    }
  }
  return "";
}

function linkParents(
  threads: LogChatThread[],
  calls: CallSite[],
  users: UserSite[],
  start: Map<string, number>,
): Map<string, LogChatThreadParent> {
  const linked = new Map<string, LogChatThreadParent>();
  const requestThread = new Map<string, string>();
  for (const thread of threads) {
    for (const turn of thread.turns) requestThread.set(turn.request.id, thread.id);
  }
  const claim = (childId: string, call: CallSite) => {
    if (!childId || childId === call.threadId || linked.has(childId)) return;
    const childStart = start.get(childId);
    if (childStart === undefined || childStart <= call.seq) return;
    linked.set(childId, { threadId: call.threadId, requestId: call.requestId, callId: call.callId });
  };
  for (const call of calls) {
    for (const [requestId, threadId] of requestThread) {
      if (containsToken(call.text, requestId)) claim(threadId, call);
    }
  }
  for (const message of users) {
    const call = precedingCall(calls, message);
    if (!call) continue;
    for (const [requestId, threadId] of requestThread) {
      if (containsToken(message.text, requestId)) claim(threadId, call);
    }
  }
  for (const call of calls) {
    if (!call.callId || !SUBAGENT_TOOL.test(call.name)) continue;
    for (const thread of threads) {
      if (thread.id === call.threadId || linked.has(thread.id)) continue;
      const childStart = start.get(thread.id);
      if (childStart === undefined || childStart <= call.seq) continue;
      if (containsToken(firstUserText(thread), call.callId)) {
        linked.set(thread.id, { threadId: call.threadId, requestId: call.requestId, callId: call.callId });
      }
    }
  }
  for (const call of calls) {
    if (!SUBAGENT_TOOL.test(call.name)) continue;
    const prompts = subagentPrompts(call.text);
    if (!prompts.length) continue;
    for (const thread of threads) {
      if (thread.id === call.threadId || linked.has(thread.id)) continue;
      const childStart = start.get(thread.id);
      if (childStart === undefined || childStart <= call.seq) continue;
      const user = normalizedText(firstUserText(thread));
      if (prompts.some((prompt) => promptMatchesUser(prompt, user))) {
        linked.set(thread.id, { threadId: call.threadId, requestId: call.requestId, callId: call.callId });
        break;
      }
    }
  }
  return linked;
}

function pickMain(threads: LogChatThread[], parents: Map<string, LogChatThreadParent>): LogChatThread | null {
  if (!threads.length) return null;
  const unlinked = threads.filter((thread) => !parents.has(thread.id));
  return unlinked.find((thread) => !isHelperTask(thread)) ?? unlinked[0] ?? threads[0]!;
}

function classifyThreads(threads: LogChatThread[], orderOf: Map<string, number>): void {
  for (const thread of threads) {
    thread.parent = null;
    thread.kind = "main";
    thread.title = "";
    thread.stats = threadStats(thread.turns);
    for (const turn of thread.turns) turn.children = [];
  }
  if (!threads.length) return;
  const { calls, users, start } = timeline(threads, orderOf);
  const parents = linkParents(threads, calls, users, start);
  const main = pickMain(threads, parents);
  for (const thread of threads) {
    const parent = thread === main ? null : (parents.get(thread.id) ?? null);
    thread.parent = parent;
    thread.kind = thread === main ? "main" : parent ? "subagent" : "helper";
    thread.title = threadTitle(thread, parent, calls);
  }
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  for (const thread of threads) {
    const parent = thread.parent;
    if (!parent) continue;
    const turn = byId.get(parent.threadId)?.turns.find((item) => item.request.id === parent.requestId);
    if (turn && !turn.children.includes(thread.id)) turn.children.push(thread.id);
  }
}

export class SessionChatBuilder {
  private states: ThreadState[] = [];
  private added = 0;
  private orderOf = new Map<string, number>();

  add(source: ChatSource): void {
    const { input, output, request } = source;
    const anchor = anchorOf(input);
    const state = this.match(anchor, input.length);
    if (!state) {
      this.start(
        source,
        anchor,
        this.states.some((item) => item.anchor === anchor && item.inputLength > input.length),
      );
      return;
    }
    const tail = input.slice(state.inputLength);
    const echoed = echoedLength(tail, state.output);
    const fresh = tail.slice(echoed).filter((entry) => !isSystem(entry));
    const repeated =
      !fresh.length &&
      output.length > 0 &&
      output.length === state.output.length &&
      output.every((entry, index) => sameEntry(entry, state.output[index]!));
    const resent = state.inputLength + echoed - state.thread.system.length;
    this.orderOf.set(request.id, this.added++);
    state.thread.turns.push({
      request: { ...request, resent: Math.max(0, resent), repeated },
      input: fresh.map(clipped),
      output: repeated ? [] : output.map(clipped),
      restart: false,
      children: [],
    });
    if (!state.thread.models.includes(request.model)) state.thread.models.push(request.model);
    state.thread.stats = threadStats(state.thread.turns);
    state.inputLength = input.length;
    if (output.length) state.output = output;
  }

  threads(): LogChatThread[] {
    const threads = this.states.map((state) => state.thread);
    classifyThreads(threads, this.orderOf);
    return threads;
  }

  private match(anchor: string, length: number): ThreadState | undefined {
    let best: ThreadState | undefined;
    for (const state of this.states) {
      if (state.anchor !== anchor || state.inputLength > length) continue;
      if (!best || state.inputLength > best.inputLength) best = state;
    }
    return best;
  }

  private start(source: ChatSource, anchor: string, restart: boolean): void {
    const { input, output, request } = source;
    this.orderOf.set(request.id, this.added++);
    const turn: LogChatTurn = {
      request: { ...request, resent: 0, repeated: false },
      input: input.filter((entry) => !isSystem(entry)).map(clipped),
      output: output.map(clipped),
      restart,
      children: [],
    };
    this.states.push({
      thread: {
        id: request.id,
        kind: "main",
        title: "",
        parent: null,
        system: input.filter(isSystem).map(clipped),
        models: [request.model],
        turns: [turn],
        stats: threadStats([turn]),
      },
      anchor,
      inputLength: input.length,
      output,
    });
  }
}
