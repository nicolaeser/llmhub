import { checkServerUrl } from "@/lib/mcp/url-guard";
import { parseJsonOrNull } from "@/lib/utils/json";
import { cancelQuietly } from "@/lib/utils/streams";
import type { SyncBudget, SyncHttp, SyncHttpRequest, SyncHttpResponse, SyncTransport } from "@/types/knowledge-sync";

export const SYNC_ERROR_CODES = [
  "CONNECTION_URL_BLOCKED",
  "CONNECTION_REJECTED",
  "CONNECTION_NEEDS_AUTH",
  "CONNECTION_UNREACHABLE",
  "CONNECTION_RATE_LIMITED",
  "CONNECTION_RESPONSE_INVALID",
  "SYNC_NOT_FOUND",
  "SYNC_GONE",
  "SYNC_TOO_LARGE",
  "SYNC_BUDGET_EXCEEDED",
  "SYNC_UNSUPPORTED_ITEM",
] as const;

export type SyncErrorCode = (typeof SYNC_ERROR_CODES)[number];

export class SyncError extends Error {
  constructor(
    readonly code: SyncErrorCode,
    readonly status = 0,
  ) {
    super(code);
    this.name = "SyncError";
  }
}

export function syncCodeOf(err: unknown): SyncErrorCode | null {
  return err instanceof SyncError ? err.code : null;
}

export const DEFAULT_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 60_000;
const BASE_BACKOFF_MS = 1000;
const REQUEST_TIMEOUT_MS = 60_000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

export function retryAfterMs(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new SyncError("SYNC_BUDGET_EXCEEDED"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SyncError("SYNC_BUDGET_EXCEEDED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelQuietly(response.body);
    throw new SyncError("SYNC_TOO_LARGE", response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > maxBytes) {
      await cancelQuietly(reader);
      throw new SyncError("SYNC_TOO_LARGE", response.status);
    }
    chunks.push(next.value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function transportFailure(err: unknown): SyncError {
  if (err instanceof SyncError) return err;
  const message = err instanceof Error ? err.message : "";
  if (/^MCP_URL_/.test(message)) return new SyncError("CONNECTION_URL_BLOCKED");
  return new SyncError("CONNECTION_UNREACHABLE");
}

function failureFor(status: number): SyncError {
  if (status === 401 || status === 403) return new SyncError("CONNECTION_REJECTED", status);
  if (status === 404) return new SyncError("SYNC_NOT_FOUND", status);
  if (status === 410) return new SyncError("SYNC_GONE", status);
  if (status === 429) return new SyncError("CONNECTION_RATE_LIMITED", status);
  return new SyncError("CONNECTION_UNREACHABLE", status);
}

function sameOrigin(a: string, b: string): boolean {
  return new URL(a).origin === new URL(b).origin;
}

function withoutCredentials(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !["authorization", "cookie", "x-api-key", "private-token", "notion-version"].includes(name.toLowerCase()),
    ),
  );
}

export function createSyncHttp(input: {
  transport: SyncTransport;
  internal: boolean;
  signal: AbortSignal;
  budget?: SyncBudget;
  minIntervalMs?: number;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}): SyncHttp {
  const now = input.now ?? Date.now;
  const wait = input.wait ?? sleep;
  const usage = { requests: 0, bytes: 0 };
  let lastAt = 0;

  const guard = (url: string): string => {
    const verdict = checkServerUrl(url, input.internal);
    if (!verdict.ok) throw new SyncError("CONNECTION_URL_BLOCKED");
    return verdict.url.toString();
  };

  const charge = (bytes: number) => {
    usage.bytes += bytes;
    if (input.budget && usage.bytes > input.budget.bytes) throw new SyncError("SYNC_BUDGET_EXCEEDED");
  };

  const pace = async () => {
    if (input.signal.aborted) throw new SyncError("SYNC_BUDGET_EXCEEDED");
    if (input.budget) {
      if (usage.requests >= input.budget.requests || now() >= input.budget.deadline) throw new SyncError("SYNC_BUDGET_EXCEEDED");
    }
    usage.requests += 1;
    const interval = input.minIntervalMs ?? 0;
    const gap = lastAt + interval - now();
    if (interval > 0 && gap > 0) await wait(gap, input.signal);
    lastAt = now();
  };

  const send = async (
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<{ response: Response; url: string }> => {
    let target = guard(url);
    let currentMethod = method;
    let currentHeaders = headers;
    let currentBody = body;
    for (let hop = 0; ; hop++) {
      await pace();
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
      let response: Response;
      try {
        response = await input.transport(target, { method: currentMethod, headers: currentHeaders, body: currentBody, signal });
      } catch (err) {
        if (input.signal.aborted) throw new SyncError("SYNC_BUDGET_EXCEEDED");
        throw transportFailure(err);
      }
      if (!REDIRECT_STATUS.has(response.status)) return { response, url: target };
      await cancelQuietly(response.body);
      const location = response.headers.get("location");
      if (!location || hop >= MAX_REDIRECTS) throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
      const next = guard(new URL(location, target).toString());
      if (!sameOrigin(next, target)) currentHeaders = withoutCredentials(currentHeaders);
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === "POST")) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      target = next;
    }
  };

  const request = async (url: string, init: SyncHttpRequest = {}): Promise<SyncHttpResponse> => {
    const method = init.method ?? "GET";
    const headers = init.headers ?? {};
    const maxBytes = init.maxBytes ?? DEFAULT_RESPONSE_BYTES;
    for (let attempt = 1; ; attempt++) {
      const { response, url: finalUrl } = await send(url, method, headers, init.body);
      const accepted = (response.status >= 200 && response.status < 300) || (init.accept ?? []).includes(response.status);
      if (!accepted && RETRY_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
        await cancelQuietly(response.body);
        const hinted = retryAfterMs(response.headers.get("retry-after"), now());
        const delay = Math.min(MAX_RETRY_WAIT_MS, hinted ?? BASE_BACKOFF_MS * 2 ** (attempt - 1));
        if (input.budget && now() + delay >= input.budget.deadline) throw failureFor(response.status);
        await wait(delay, input.signal);
        continue;
      }
      if (!accepted) {
        await cancelQuietly(response.body);
        throw failureFor(response.status);
      }
      const bytes = await readCapped(response, maxBytes);
      charge(bytes.byteLength);
      return {
        status: response.status,
        headers: response.headers,
        url: finalUrl,
        bytes,
        text: () => new TextDecoder().decode(bytes),
        json: () => parseJsonOrNull(new TextDecoder().decode(bytes)),
      };
    }
  };

  return { request, used: () => ({ ...usage }) };
}

export function jsonOf(response: SyncHttpResponse): Record<string, unknown> {
  const parsed = response.json();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
  return parsed as Record<string, unknown>;
}

export function basicAuth(user: string, secret: string): string {
  return `Basic ${Buffer.from(`${user}:${secret}`, "utf8").toString("base64")}`;
}

const PUBLIC_CODES: Record<SyncErrorCode, string> = {
  CONNECTION_URL_BLOCKED: "CONNECTION_URL_BLOCKED",
  CONNECTION_REJECTED: "CONNECTION_REJECTED",
  CONNECTION_NEEDS_AUTH: "CONNECTION_NEEDS_AUTH",
  CONNECTION_UNREACHABLE: "CONNECTION_UNREACHABLE",
  CONNECTION_RATE_LIMITED: "CONNECTION_RATE_LIMITED",
  CONNECTION_RESPONSE_INVALID: "CONNECTION_RESPONSE_INVALID",
  SYNC_NOT_FOUND: "NOT_FOUND",
  SYNC_GONE: "NOT_FOUND",
  SYNC_TOO_LARGE: "CONNECTION_RESPONSE_INVALID",
  SYNC_BUDGET_EXCEEDED: "CONNECTION_UNREACHABLE",
  SYNC_UNSUPPORTED_ITEM: "CONNECTION_RESPONSE_INVALID",
};

export function publicSyncCode(code: SyncErrorCode): string {
  return PUBLIC_CODES[code];
}
