import "server-only";
import { Agent, buildConnector } from "undici";
import { env } from "@/lib/env";
import { jevEndpointFor } from "@/lib/gateway/catalog/jev-source";
import { screenedLookup } from "@/lib/http/outbound-guard";
import { readLimitedText } from "@/lib/mcp/sse";
import { addressAllowed, checkServerUrl } from "@/lib/mcp/url-guard";
import { logger } from "@/lib/logging/logger";
import { parseJsonOrNull } from "@/lib/utils/json";
import { cancelQuietly } from "@/lib/utils/streams";
import type { JevErrorCode, JevSettings } from "@/types/model-catalog";

const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const METHOD_KEEPING_REDIRECTS = new Set([307, 308]);
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "x-api-key"]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_NODATA", "EAI_FAIL"]);
const TLS_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "EPROTO",
]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

export class JevError extends Error {
  constructor(
    readonly code: JevErrorCode,
    readonly status = 0,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "JevError";
  }
}

class JevTargetBlocked extends Error {
  readonly code = "JEV_URL_BLOCKED";

  constructor(readonly host: string) {
    super(`refused to connect to ${host}`);
    this.name = "JevTargetBlocked";
  }
}

export type JevEndpointTarget = {
  url: string;
  internal: boolean;
  headers: Record<string, string>;
};

export type JevEndpointAnswer = { json: unknown; status: number };

function hostAllowed(hostname: string, internal: boolean): boolean {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return URL.canParse(`https://${host}`) && checkServerUrl(`https://${host}`, internal).ok;
}

function jevConnector(internal: boolean): buildConnector.connector {
  const connect = buildConnector({
    lookup: screenedLookup(
      (address) => addressAllowed(address, internal),
      (hostname) => new JevTargetBlocked(hostname),
    ),
  });
  return (target, callback) => {
    if (!hostAllowed(target.hostname, internal)) {
      callback(new JevTargetBlocked(target.hostname), null);
      return;
    }
    return connect(target, callback);
  };
}

const dispatchers = new Map<boolean, Agent>();

function jevDispatcher(internal: boolean): Agent {
  let agent = dispatchers.get(internal);
  if (!agent) {
    agent = new Agent({ connect: jevConnector(internal) });
    dispatchers.set(internal, agent);
  }
  return agent;
}

export function jevEndpointTarget(settings: JevSettings): JevEndpointTarget {
  const systemOne = settings.source === "system_one";
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (settings.api_key) headers.Authorization = `Bearer ${settings.api_key}`;
  if (systemOne) {
    headers["HTTP-Referer"] = env.NEXT_PUBLIC_APP_URL;
    headers["X-Title"] = "LLM Hub";
  }
  return {
    url: jevEndpointFor(systemOne ? "" : settings.base_url),
    internal: !systemOne && settings.internal,
    headers,
  };
}

export function jevStatusCode(status: number): JevErrorCode {
  if (status === 401 || status === 403) return "JEV_AUTH";
  if (status === 402) return "JEV_CREDITS";
  if (status === 429) return "JEV_RATE_LIMITED";
  if (status === 404 || status === 405) return "JEV_NOT_FOUND";
  if (status === 408 || status === 504) return "JEV_TIMEOUT";
  return "JEV_FAILED";
}

function errorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  while (current && chain.length < 6) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

export function jevTransportCode(err: unknown): JevErrorCode {
  const chain = errorChain(err);
  const codes = chain.map((item) => (item as { code?: unknown } | null)?.code).filter((code): code is string => typeof code === "string");
  if (chain.some((item) => item instanceof JevTargetBlocked)) return "JEV_URL_BLOCKED";
  if (chain.some((item) => item instanceof Error && (item.name === "TimeoutError" || item.name === "AbortError"))) return "JEV_TIMEOUT";
  if (codes.some((code) => TIMEOUT_CODES.has(code))) return "JEV_TIMEOUT";
  if (codes.some((code) => DNS_CODES.has(code))) return "JEV_DNS";
  if (codes.some((code) => TLS_CODES.has(code) || code.startsWith("ERR_TLS") || code.startsWith("ERR_SSL") || code.startsWith("CERT_"))) {
    return "JEV_TLS";
  }
  return "JEV_UNREACHABLE";
}

function withoutCredentials(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase())));
}

function blockedTarget(url: string, internal: boolean): URL {
  const verdict = checkServerUrl(url, internal);
  if (!verdict.ok) throw new JevError("JEV_URL_BLOCKED");
  return verdict.url;
}

export async function postJevEndpoint(target: JevEndpointTarget, body: unknown, timeoutMs: number): Promise<JevEndpointAnswer> {
  const signal = AbortSignal.timeout(timeoutMs);
  const payload = JSON.stringify(body);
  let url = blockedTarget(target.url, target.internal);
  let headers = target.headers;
  for (let hop = 0; ; hop += 1) {
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: "POST",
        headers,
        body: payload,
        signal,
        redirect: "manual",
        dispatcher: jevDispatcher(target.internal),
      } as RequestInit);
    } catch (err) {
      const code = jevTransportCode(err);
      if (code === "JEV_URL_BLOCKED") logger.warn("catalog.jev_blocked", { host: url.hostname, protocol: url.protocol });
      throw new JevError(code, 0, { cause: err });
    }
    if (REDIRECT_STATUS.has(res.status)) {
      await cancelQuietly(res.body);
      const location = res.headers.get("location");
      if (!location || !METHOD_KEEPING_REDIRECTS.has(res.status) || hop >= MAX_REDIRECTS) throw new JevError("JEV_REDIRECT", res.status);
      const next = blockedTarget(new URL(location, url).toString(), target.internal);
      if (next.origin !== url.origin) headers = withoutCredentials(headers);
      url = next;
      continue;
    }
    if (!res.ok) {
      await cancelQuietly(res.body);
      throw new JevError(jevStatusCode(res.status), res.status);
    }
    let text: string;
    try {
      text = await readLimitedText(res, MAX_RESPONSE_BYTES);
    } catch (err) {
      throw new JevError(signal.aborted ? "JEV_TIMEOUT" : "JEV_INVALID_RESPONSE", res.status, { cause: err });
    }
    return { json: parseJsonOrNull(text), status: res.status };
  }
}
