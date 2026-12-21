import { randomBytes, timingSafeEqual } from "node:crypto";
import { Agent, createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type LookupFunction, type Socket } from "node:net";

export const EGRESS_MARKER = "x-llmhub-egress";
export const EGRESS_CONNECT_TIMEOUT_MS = 10_000;
const FAILURE_TTL_MS = 30_000;
const FAILURE_LIMIT = 1_000;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  EGRESS_MARKER,
]);
const SIGNAL_ERRORS = new Set(["AbortError", "TimeoutError"]);

export type EgressTarget = { hostname: string; port: number; protocol: "http:" | "https:" };

export type EgressPolicy = {
  name: string;
  hostAllowed: (hostname: string) => boolean;
  lookup: LookupFunction;
  refused: (hostname: string) => Error;
  onRefused?: (err: Error, target: EgressTarget) => void;
};

type EgressProxy = { url: string; headers: Record<string, string>; respectNoProxy: false };

type EgressFailure = { error: Error; blocked: boolean; at: number };

type EgressState = {
  secret: string;
  port: Promise<number>;
  policies: Map<string, EgressPolicy>;
  proxies: Map<string, EgressProxy>;
  agents: Map<string, Agent>;
  failures: Map<string, EgressFailure>;
  guarded?: { policy: EgressPolicy; original: typeof fetch; fetch: typeof fetch };
};

const holder = globalThis as typeof globalThis & { __llmhubEgress?: EgressState };

export class EgressConnectTimeoutError extends Error {
  readonly code = "UND_ERR_CONNECT_TIMEOUT";

  constructor(readonly host: string) {
    super(`connect to ${host} timed out`);
    this.name = "ConnectTimeoutError";
  }
}

function hostOf(raw: string): string {
  return raw.replace(/^\[|\]$/g, "").toLowerCase();
}

function failureKey(policy: string, hostname: string, port: number): string {
  return `${policy} ${hostOf(hostname)} ${port}`;
}

function targetOf(url: URL): EgressTarget | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return { hostname: hostOf(url.hostname), port, protocol: url.protocol };
}

function connectTarget(authority: string): { hostname: string; port: number } | null {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(authority);
  if (!match) return null;
  const port = Number(match[2]);
  return port > 0 && port < 65_536 ? { hostname: hostOf(match[1]!), port } : null;
}

function state(): EgressState {
  if (holder.__llmhubEgress) return holder.__llmhubEgress;
  const secret = randomBytes(24).toString("hex");
  const created: EgressState = {
    secret,
    port: listen(),
    policies: new Map(),
    proxies: new Map(),
    agents: new Map(),
    failures: new Map(),
  };
  holder.__llmhubEgress = created;
  return created;
}

function record(policy: EgressPolicy, target: { hostname: string; port: number }, error: Error, blocked: boolean): void {
  const { failures } = state();
  const now = Date.now();
  if (failures.size >= FAILURE_LIMIT) {
    for (const [key, entry] of failures) if (now - entry.at > FAILURE_TTL_MS || failures.size >= FAILURE_LIMIT) failures.delete(key);
  }
  failures.set(failureKey(policy.name, target.hostname, target.port), { error, blocked, at: now });
}

function policyOf(header: string | undefined): EgressPolicy | null {
  const { secret, policies } = state();
  const [scheme, token] = (header ?? "").split(" ");
  if (scheme !== "Basic" || !token) return null;
  const decoded = Buffer.from(token, "base64").toString("utf8");
  const split = decoded.indexOf(":");
  const offered = Buffer.from(decoded.slice(split + 1));
  const expected = Buffer.from(secret);
  if (split < 0 || offered.length !== expected.length || !timingSafeEqual(offered, expected)) return null;
  return policies.get(decoded.slice(0, split)) ?? null;
}

function refuse(policy: EgressPolicy, target: EgressTarget): Error {
  const err = policy.refused(target.hostname);
  policy.onRefused?.(err, target);
  return err;
}

function refusalIn(policy: EgressPolicy, err: Error): Error | null {
  const refusedName = policy.refused("").name;
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (current.name === refusedName) return current;
    current = current.cause;
  }
  return null;
}

function openUpstream(policy: EgressPolicy, target: EgressTarget, onReady: (socket: Socket) => void, onFail: (err: Error) => void): void {
  if (!policy.hostAllowed(target.hostname)) {
    onFail(refuse(policy, target));
    return;
  }
  const upstream = connect({ host: target.hostname, port: target.port, lookup: policy.lookup });
  const timer = setTimeout(() => upstream.destroy(new EgressConnectTimeoutError(target.hostname)), EGRESS_CONNECT_TIMEOUT_MS);
  let opened = false;
  upstream.once("connect", () => {
    opened = true;
    clearTimeout(timer);
    onReady(upstream);
  });
  upstream.once("error", (err) => {
    clearTimeout(timer);
    if (!opened) {
      const refusal = refusalIn(policy, err);
      if (refusal) policy.onRefused?.(refusal, target);
      onFail(refusal ?? err);
    }
  });
}

function tunnel(request: IncomingMessage, client: Socket, head: Buffer): void {
  client.on("error", () => undefined);
  const policy = policyOf(request.headers["proxy-authorization"]);
  if (!policy) {
    client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    return;
  }
  const authority = connectTarget(request.url ?? "");
  if (!authority) {
    client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }
  const target: EgressTarget = { ...authority, protocol: "https:" };
  openUpstream(
    policy,
    target,
    (upstream) => {
      if (client.destroyed) {
        upstream.destroy();
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      upstream.pipe(client);
      client.pipe(upstream);
    },
    (err) => {
      const blocked = refusalIn(policy, err) !== null;
      record(policy, target, err, blocked);
      client.end(`HTTP/1.1 ${blocked ? "403 Forbidden" : "502 Bad Gateway"}\r\n${EGRESS_MARKER}: ${blocked ? "blocked" : "failed"}\r\n\r\n`);
    },
  );
}

function agentFor(policy: EgressPolicy): Agent {
  const { agents } = state();
  let agent = agents.get(policy.name);
  if (!agent) {
    agent = new Agent({ keepAlive: true });
    agents.set(policy.name, agent);
  }
  return agent;
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name)));
}

function failResponse(response: ServerResponse, blocked: boolean): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(blocked ? 403 : 502, { [EGRESS_MARKER]: blocked ? "blocked" : "failed", "content-length": "0", connection: "close" });
  response.end();
}

function forward(request: IncomingMessage, response: ServerResponse): void {
  const policy = policyOf(request.headers["proxy-authorization"]);
  if (!policy) {
    response.writeHead(407, { "content-length": "0", connection: "close" });
    response.end();
    return;
  }
  const url = URL.canParse(request.url ?? "") ? new URL(request.url!) : null;
  const target = url?.protocol === "http:" ? targetOf(url) : null;
  if (!url || !target) {
    response.writeHead(400, { "content-length": "0", connection: "close" });
    response.end();
    return;
  }
  const fail = (err: Error) => {
    const refusal = refusalIn(policy, err);
    record(policy, target, refusal ?? err, refusal !== null);
    failResponse(response, refusal !== null);
  };
  if (!policy.hostAllowed(target.hostname)) {
    fail(refuse(policy, target));
    return;
  }
  let connected = false;
  const upstream = httpRequest(
    {
      host: target.hostname,
      port: target.port,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: forwardHeaders(request.headers),
      lookup: policy.lookup,
      agent: agentFor(policy),
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.statusMessage, forwardHeaders(answer.headers));
      answer.pipe(response);
      answer.on("error", () => response.destroy());
    },
  );
  const timer = setTimeout(() => {
    if (!connected) upstream.destroy(new EgressConnectTimeoutError(target.hostname));
  }, EGRESS_CONNECT_TIMEOUT_MS);
  upstream.on("socket", (socket) => {
    if (!socket.pending) {
      connected = true;
      clearTimeout(timer);
      return;
    }
    socket.once("connect", () => {
      connected = true;
      clearTimeout(timer);
    });
  });
  upstream.on("error", (err) => {
    clearTimeout(timer);
    const refusal = refusalIn(policy, err);
    if (refusal) policy.onRefused?.(refusal, target);
    if (response.headersSent) response.destroy();
    else fail(err);
  });
  response.on("close", () => {
    clearTimeout(timer);
    if (!response.writableFinished) upstream.destroy();
  });
  request.pipe(upstream);
}

function listen(): Promise<number> {
  const server = createServer(forward);
  server.on("connect", tunnel);
  server.on("clientError", (_err, socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("egress proxy has no port"));
    });
  });
}

export function registerEgressPolicy(policy: EgressPolicy): void {
  state().policies.set(policy.name, policy);
}

async function proxyFor(policy: EgressPolicy): Promise<EgressProxy> {
  const current = state();
  if (current.policies.get(policy.name) !== policy) registerEgressPolicy(policy);
  let proxy = current.proxies.get(policy.name);
  if (!proxy) {
    const port = await current.port;
    proxy = current.proxies.get(policy.name) ?? {
      url: `http://127.0.0.1:${port}`,
      headers: { "Proxy-Authorization": `Basic ${Buffer.from(`${policy.name}:${current.secret}`).toString("base64")}` },
      respectNoProxy: false,
    };
    current.proxies.set(policy.name, proxy);
  }
  return proxy;
}

function requestUrl(input: RequestInfo | URL): URL | null {
  const raw = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
  return URL.canParse(raw) ? new URL(raw) : null;
}

function recentFailure(policy: EgressPolicy, target: EgressTarget, since: number): EgressFailure | null {
  const { failures } = state();
  const exact = failures.get(failureKey(policy.name, target.hostname, target.port));
  if (exact && exact.at >= since) return exact;
  let latest: EgressFailure | null = null;
  const prefix = `${policy.name} `;
  for (const [key, entry] of failures) {
    if (key.startsWith(prefix) && entry.at >= since && (!latest || entry.at > latest.at)) latest = entry;
  }
  return latest;
}

function networkError(err: unknown): err is Error & { code: string } {
  if (!(err instanceof Error) || SIGNAL_ERRORS.has(err.name) || err.message === "fetch failed") return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && !code.startsWith("ERR_INVALID");
}

function fetchFailed(cause: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

export async function egressFetch(fetcher: typeof fetch, policy: EgressPolicy, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = requestUrl(input);
  const target = url ? targetOf(url) : null;
  if (!target || (init as { unix?: unknown } | undefined)?.unix) return fetcher(input, init);
  const proxy = await proxyFor(policy);
  const since = Date.now();
  let res: Response;
  try {
    res = await fetcher(input, { ...init, proxy } as RequestInit);
  } catch (err) {
    const failure = recentFailure(policy, target, since);
    if (failure && (err as { code?: unknown })?.code === "ERR_PROXY_TUNNEL") throw fetchFailed(failure.error);
    if (failure && networkError(err)) throw fetchFailed(failure.error);
    if (networkError(err)) throw fetchFailed(err);
    throw err;
  }
  const marker = res.headers.get(EGRESS_MARKER);
  if (marker) {
    await res.body?.cancel().catch(() => undefined);
    const failure = recentFailure(policy, target, since);
    throw fetchFailed(
      failure?.error ?? (marker === "blocked" ? policy.refused(target.hostname) : new Error(`egress to ${target.hostname} failed`)),
    );
  }
  return res;
}

function explicitPolicy(init: RequestInit | undefined): EgressPolicy | null {
  const proxy = (init as { proxy?: unknown } | undefined)?.proxy;
  if (!proxy) return null;
  const { proxies, policies } = state();
  for (const [name, known] of proxies) if (known === proxy) return policies.get(name) ?? null;
  return null;
}

export function guardFetch(policy: EgressPolicy): void {
  const current = state();
  registerEgressPolicy(policy);
  if (current.guarded) {
    current.guarded.policy = policy;
    return;
  }
  const original = globalThis.fetch;
  const guarded = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) =>
      egressFetch(original, explicitPolicy(init) ?? holder.__llmhubEgress!.guarded!.policy, input, init),
    original,
  ) as typeof fetch;
  current.guarded = { policy, original, fetch: guarded };
  globalThis.fetch = guarded;
}

export function unguardedFetch(): typeof fetch {
  return holder.__llmhubEgress?.guarded?.original ?? globalThis.fetch;
}
