import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sessionSecrets, signingSecret } from "@/lib/crypto";
import type { JsonMap } from "@/types/gateway";
import type { McpLogLevel } from "@/types/mcp";

export const MCP_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MCP_REQUEST_STATE_TTL_MS = 10 * 60 * 1000;
export const MCP_SESSION_MEMORY = 10_000;
export const MCP_SESSION_SUBSCRIPTIONS = 100;
export const MCP_REPLY_TIMEOUT_MS = 5 * 60 * 1000;
export const MCP_PENDING_PER_CHANNEL = 8;

const SESSION_PREFIX = "mcs1";
const STATE_PREFIX = "mrs1";
const MAX_CAPABILITY_BYTES = 2_048;

export type McpSession = { id: string; version: string; capabilities: JsonMap };

type SessionClaims = { o: string; p: string; v: string; c: JsonMap; t: number; n: string };

type StateClaims = { o: string; m: string; d: string; t: number; r: JsonMap };

type SessionMemory = { level: McpLogLevel | null; subscriptions: Set<string> };

type PendingReply = { resolve(message: JsonMap): void };

type Registry = {
  ended: Map<string, number>;
  memory: Map<string, SessionMemory>;
  running: Map<string, AbortController>;
  pending: Map<string, Map<string, PendingReply>>;
};

const holder = globalThis as typeof globalThis & { __llmhubMcpSessions?: Registry };

function registry(): Registry {
  holder.__llmhubMcpSessions ??= { ended: new Map(), memory: new Map(), running: new Map(), pending: new Map() };
  return holder.__llmhubMcpSessions;
}

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function mac(purpose: string, payload: string, secret = signingSecret()): string {
  return createHmac("sha256", secret).update(`mcp-${purpose}:${payload}`).digest("base64url");
}

function sameMac(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function ownerTag(owner: string): string {
  return createHash("sha256").update(`mcp-owner:${owner}`).digest("base64url").slice(0, 22);
}

function sealClaims(prefix: string, claims: object): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${prefix}.${payload}.${mac(prefix, payload)}`;
}

function openClaims(prefix: string, token: string): JsonMap | null {
  const [head, payload, signature, extra] = token.split(".");
  if (head !== prefix || !payload || !signature || extra !== undefined) return null;
  if (!sessionSecrets().some((secret) => sameMac(signature, mac(prefix, payload, secret)))) return null;
  try {
    return asMap(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

export function sessionCapabilities(capabilities: unknown): JsonMap {
  const map = asMap(capabilities) ?? {};
  const kept: JsonMap = {};
  for (const name of ["elicitation", "sampling", "roots"]) {
    const value = asMap(map[name]);
    if (value) kept[name] = value;
  }
  return JSON.stringify(kept).length > MAX_CAPABILITY_BYTES ? {} : kept;
}

export function mintMcpSession(owner: string, scopePath: string, version: string, capabilities: unknown, now = Date.now()): string {
  const claims: SessionClaims = {
    o: ownerTag(owner),
    p: scopePath,
    v: version,
    c: sessionCapabilities(capabilities),
    t: now,
    n: randomBytes(9).toString("base64url"),
  };
  return sealClaims(SESSION_PREFIX, claims);
}

function pruneEnded(now: number): void {
  const ended = registry().ended;
  for (const [id, at] of ended) {
    if (now - at <= MCP_SESSION_TTL_MS && ended.size <= MCP_SESSION_MEMORY) break;
    ended.delete(id);
  }
}

export function readMcpSession(id: string, owner: string, scopePath: string, now = Date.now()): McpSession | null {
  if (id.length > 4_096 || registry().ended.has(id)) return null;
  const claims = openClaims(SESSION_PREFIX, id) as Partial<SessionClaims> | null;
  if (!claims || claims.o !== ownerTag(owner) || claims.p !== scopePath || typeof claims.v !== "string") return null;
  if (typeof claims.t !== "number" || now - claims.t > MCP_SESSION_TTL_MS || claims.t - now > 60_000) return null;
  return { id, version: claims.v, capabilities: asMap(claims.c) ?? {} };
}

export function endMcpSession(id: string, now = Date.now()): void {
  const state = registry();
  state.ended.set(id, now);
  state.memory.delete(id);
  pruneEnded(now);
}

function memoryOf(id: string, create: boolean): SessionMemory | null {
  const memory = registry().memory;
  let entry = memory.get(id);
  if (!entry && create) {
    entry = { level: null, subscriptions: new Set() };
    memory.set(id, entry);
    while (memory.size > MCP_SESSION_MEMORY) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
    }
  }
  if (entry) {
    memory.delete(id);
    memory.set(id, entry);
  }
  return entry ?? null;
}

export function setChannelLogLevel(channel: string, level: McpLogLevel): void {
  if (!channel) return;
  memoryOf(channel, true)!.level = level;
}

export function channelLogLevel(channel: string): McpLogLevel | null {
  return channel ? (memoryOf(channel, false)?.level ?? null) : null;
}

export function subscribeChannel(channel: string, uri: string): boolean {
  if (!channel) return false;
  const entry = memoryOf(channel, true)!;
  if (!entry.subscriptions.has(uri) && entry.subscriptions.size >= MCP_SESSION_SUBSCRIPTIONS) return false;
  entry.subscriptions.add(uri);
  return true;
}

export function unsubscribeChannel(channel: string, uri: string): void {
  memoryOf(channel, false)?.subscriptions.delete(uri);
}

export function channelSubscriptions(channel: string): string[] {
  return channel ? [...(memoryOf(channel, false)?.subscriptions ?? [])] : [];
}

function runningKey(channel: string, id: string | number): string {
  return `${channel}\u0000${typeof id}:${String(id)}`;
}

export function trackMcpRequest(channel: string, id: string | number, controller: AbortController): () => void {
  if (!channel) return () => undefined;
  const key = runningKey(channel, id);
  const running = registry().running;
  running.set(key, controller);
  return () => {
    if (running.get(key) === controller) running.delete(key);
  };
}

export function cancelMcpRequest(channel: string, id: unknown): boolean {
  if (!channel || (typeof id !== "string" && typeof id !== "number")) return false;
  const controller = registry().running.get(runningKey(channel, id));
  if (!controller) return false;
  controller.abort(new Error("MCP request cancelled by the client"));
  return true;
}

export function awaitMcpReply(channel: string, id: string, signal: AbortSignal, timeoutMs = MCP_REPLY_TIMEOUT_MS): Promise<JsonMap> {
  const pending = registry().pending;
  const waiting = pending.get(channel) ?? new Map<string, PendingReply>();
  if (waiting.size >= MCP_PENDING_PER_CHANNEL) return Promise.reject(new Error("too many open client requests"));
  pending.set(channel, waiting);
  return new Promise<JsonMap>((resolve, reject) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const finish = () => {
      waiting.delete(id);
      if (!waiting.size && pending.get(channel) === waiting) pending.delete(channel);
      deadline.removeEventListener("abort", stop);
    };
    const stop = () => {
      finish();
      reject(deadline.reason instanceof Error ? deadline.reason : new Error("client reply timed out"));
    };
    if (deadline.aborted) return stop();
    waiting.set(id, {
      resolve(message) {
        finish();
        resolve(message);
      },
    });
    deadline.addEventListener("abort", stop, { once: true });
  });
}

export function deliverMcpReply(channel: string, message: JsonMap): boolean {
  if (!channel || typeof message.id !== "string") return false;
  const entry = registry().pending.get(channel)?.get(message.id);
  if (!entry) return false;
  entry.resolve(message);
  return true;
}

function stateDigest(method: string, subject: unknown): string {
  return createHash("sha256")
    .update(`${method}\u0000${JSON.stringify(subject ?? null)}`)
    .digest("base64url")
    .slice(0, 32);
}

export const MCP_REQUEST_STATE_MAX_BYTES = 16_384;

export function signRequestState(owner: string, method: string, subject: unknown, responses: JsonMap = {}, now = Date.now()): string | null {
  const claims: StateClaims = { o: ownerTag(owner), m: method, d: stateDigest(method, subject), t: now, r: responses };
  const token = sealClaims(STATE_PREFIX, claims);
  return token.length > MCP_REQUEST_STATE_MAX_BYTES ? null : token;
}

export function openRequestState(token: string, owner: string, method: string, subject: unknown, now = Date.now()): JsonMap | null {
  if (token.length > MCP_REQUEST_STATE_MAX_BYTES) return null;
  const claims = openClaims(STATE_PREFIX, token) as Partial<StateClaims> | null;
  if (!claims || claims.o !== ownerTag(owner) || claims.m !== method) return null;
  if (claims.d !== stateDigest(method, subject)) return null;
  if (typeof claims.t !== "number" || now - claims.t > MCP_REQUEST_STATE_TTL_MS || claims.t - now > 60_000) return null;
  return asMap(claims.r) ?? {};
}
