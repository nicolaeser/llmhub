import "server-only";
import db from "@/lib/db/prisma";
import { open } from "@/lib/crypto";
import { env } from "@/lib/env";
import {
  CONNECT_ACCOUNT_HEADER,
  CONNECT_HUB_HEADER,
  CONNECT_NO_LOGGING_HEADER,
  CONNECT_NO_PII_HEADER,
  CONNECT_VERSION_HEADER,
} from "@/lib/connect/protocol";
import { VERSION } from "@/lib/gateway/core";
import { GateError } from "@/lib/gateway/errors";
import type { ConnectAccountRef } from "@/types/connect";
import type { UpstreamAuth } from "@/types/providers";
import type { ResolvedDeployment } from "@/types/routing";

const LINK_TTL_MS = 10_000;
const UNFORWARDED = new Set(["host", "content-length", "content-type", "connection", "authorization", "x-api-key", "x-session-affinity"]);
const CONNECT_PATHS = new Map([
  ["/chat/completions", "/chat/completions"],
  ["/v1/chat/completions", "/chat/completions"],
  ["/v1/messages", "/messages"],
  ["/v1/messages/count_tokens", "/messages/count_tokens"],
  ["/systemone", "/systemone"],
]);

const tokens = new Map<string, { at: number; token: string | null }>();

export function viaConnect(dep: Pick<ResolvedDeployment, "provider">): boolean {
  return Boolean(dep.provider?.connect);
}

export function accountKind(dep: Pick<ResolvedDeployment, "kind" | "provider">): string {
  return dep.provider?.kind ?? dep.kind;
}

export function hubName(): string {
  return URL.canParse(env.NEXT_PUBLIC_APP_URL) ? new URL(env.NEXT_PUBLIC_APP_URL).host : "";
}

export function connectIdentity(
  options: { requireNoLogging?: boolean; requireNoPii?: boolean } = {},
): Record<string, string> {
  const name = hubName();
  return {
    ...(name ? { [CONNECT_HUB_HEADER]: name } : {}),
    [CONNECT_VERSION_HEADER]: VERSION,
    ...(options.requireNoLogging ? { [CONNECT_NO_LOGGING_HEADER]: "1" } : {}),
    ...(options.requireNoPii ? { [CONNECT_NO_PII_HEADER]: "1" } : {}),
  };
}

export function forgetConnectLink(linkId: string): void {
  tokens.delete(linkId);
}

function unshared(): GateError {
  return new GateError(503, "no_provider_key", "the connected hub no longer shares this account");
}

async function linkToken(linkId: string, now = Date.now()): Promise<string> {
  const cached = tokens.get(linkId);
  if (cached && now - cached.at < LINK_TTL_MS) {
    if (cached.token === null) throw unshared();
    return cached.token;
  }
  const row = await db.orm.public.ConnectLink.where({ id: linkId }).select("token", "status").first();

  const token = row && row.status !== "revoked" ? open(row.token) : null;
  tokens.set(linkId, { at: now, token });
  if (token === null) throw unshared();
  return token;
}

export async function connectAuth(ref: ConnectAccountRef): Promise<UpstreamAuth> {
  return {
    key: await linkToken(ref.linkId),
    headers: {
      [CONNECT_ACCOUNT_HEADER]: ref.remoteId,
      ...connectIdentity({ requireNoLogging: ref.requireNoLogging, requireNoPii: ref.requireNoPii }),
    },
  };
}

export function connectUrl(dep: ResolvedDeployment, path: string): string {
  const target = CONNECT_PATHS.get(path.startsWith("/") ? path : `/${path}`);
  const base = (dep.provider?.baseUrl ?? "").replace(/\/+$/, "");
  if (!target || !base) {
    throw new GateError(400, "unsupported_endpoint", "this endpoint is not available on accounts shared through LLM Hub Connect");
  }
  return `${base}${target}`;
}

export function connectHeaders(auth: UpstreamAuth, extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extra) {
    new Headers(extra).forEach((value, key) => {
      if (!UNFORWARDED.has(key) && !key.startsWith("x-llmhub-")) headers[key] = value;
    });
  }
  return { ...headers, "Content-Type": "application/json", Authorization: `Bearer ${auth.key}`, ...auth.headers };
}
