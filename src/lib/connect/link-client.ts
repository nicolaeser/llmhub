import "server-only";
import { open } from "@/lib/crypto";
import { CONNECT_PROTOCOL, connectBaseUrl } from "@/lib/connect/protocol";
import { connectIdentity } from "@/lib/gateway/upstreams/connect";
import { isSignInKind, PROVIDER_CATALOG } from "@/lib/gateway/upstreams/provider-kinds";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { McpError } from "@/lib/mcp/errors";
import { readLimitedText } from "@/lib/mcp/sse";
import { guardedFetch } from "@/lib/mcp/transport";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { parseJsonOrNull } from "@/lib/utils/json";
import { cancelQuietly } from "@/lib/utils/streams";
import { connectClaimSchema, connectStateSchema } from "@/schemas/connect";
import type {
  ConnectClaim,
  ConnectFetchFailure,
  ConnectState,
  ConnectStateAccount,
  ConnectStateRead,
  ConnectWireState,
} from "@/types/connect";

const STATE_TIMEOUT_MS = 20_000;
const STATE_MAX_BYTES = 8 * 1024 * 1024;
const CLAIM_MAX_BYTES = 4 * 1024;
const CLAIM_FAILURES = new Map<number, ConnectFetchFailure>([
  [401, "CONNECT_REJECTED"],
  [404, "CONNECT_INCOMPATIBLE"],
  [405, "CONNECT_INCOMPATIBLE"],
  [409, "CONNECT_INVITE_USED"],
]);

export function hubUrlAllowed(baseUrl: string, internal: boolean): boolean {
  return checkServerUrl(baseUrl, internal).ok;
}

function knownKind(kind: string): boolean {
  return PROVIDER_CATALOG.some((spec) => spec.kind === kind);
}

function stateOf(wire: ConnectWireState): ConnectState {
  const accounts: ConnectStateAccount[] = wire.accounts.flatMap((account) => {
    if (!knownKind(account.kind)) return [];
    const limits =
      account.limits && isSignInKind(account.kind)
        ? { ...account.limits, credits: null, resetCredits: null, extraUsage: null }
        : null;
    return [{ ...account, limits }];
  });
  return { protocol: wire.protocol, hub: wire.hub, share: wire.share, logging: wire.logging ?? null, accounts, at: wire.at };
}

function failed(failure: ConnectFetchFailure): ConnectStateRead {
  return { ok: false, failure };
}

export async function claimConnectInvite(target: { baseUrl: string; invite: string; internal: boolean }): Promise<ConnectClaim> {
  let res: Response;
  try {
    res = await guardedFetch(target.internal)(`${connectBaseUrl(target.baseUrl)}/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${target.invite}`, accept: "application/json", ...connectIdentity() },
      signal: AbortSignal.timeout(STATE_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof McpError && err.message.startsWith("MCP_URL_")) return { ok: false, failure: "CONNECT_URL_BLOCKED" };
    logger.warn("connect.claim_unreachable", errorFields(err));
    return { ok: false, failure: "CONNECT_UNREACHABLE" };
  }
  if (!res.ok) {
    await cancelQuietly(res.body);
    return { ok: false, failure: CLAIM_FAILURES.get(res.status) ?? "CONNECT_UNREACHABLE" };
  }
  const text = await readLimitedText(res, CLAIM_MAX_BYTES).catch(() => "");
  const parsed = connectClaimSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success || parsed.data.protocol > CONNECT_PROTOCOL) return { ok: false, failure: "CONNECT_INCOMPATIBLE" };
  return { ok: true, secret: parsed.data.secret };
}

export async function readConnectState(target: {
  baseUrl: string;
  token: string;
  internal: boolean;
  requireNoLogging?: boolean;
  requireNoPii?: boolean;
}): Promise<ConnectStateRead> {
  let res: Response;
  try {
    res = await guardedFetch(target.internal)(`${connectBaseUrl(target.baseUrl)}/state`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${target.token}`,
        accept: "application/json",
        ...connectIdentity({ requireNoLogging: target.requireNoLogging, requireNoPii: target.requireNoPii }),
      },
      signal: AbortSignal.timeout(STATE_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof McpError && err.message.startsWith("MCP_URL_")) return failed("CONNECT_URL_BLOCKED");
    logger.warn("connect.state_unreachable", errorFields(err));
    return failed("CONNECT_UNREACHABLE");
  }
  if (res.status === 401) {
    await cancelQuietly(res.body);
    return failed("CONNECT_REJECTED");
  }
  if (!res.ok) {
    await cancelQuietly(res.body);
    return failed("CONNECT_UNREACHABLE");
  }
  const text = await readLimitedText(res, STATE_MAX_BYTES).catch(() => "");
  const parsed = connectStateSchema.safeParse(parseJsonOrNull(text));
  if (!parsed.success || parsed.data.protocol > CONNECT_PROTOCOL) return failed("CONNECT_INCOMPATIBLE");
  return { ok: true, state: stateOf(parsed.data) };
}

export function readLinkState(link: {
  baseUrl: string;
  token: string;
  internal: boolean;
  requireNoLogging: boolean;
  requireNoPii: boolean;
}): Promise<ConnectStateRead> {
  return readConnectState({
    baseUrl: link.baseUrl,
    token: open(link.token),
    internal: link.internal,
    requireNoLogging: link.requireNoLogging,
    requireNoPii: link.requireNoPii,
  });
}
