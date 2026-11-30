import { CONNECT_PREFIX } from "@/lib/gateway/api-paths";
import type { ConnectAccountStatus, ConnectInvite } from "@/types/connect";

export const CONNECT_PROTOCOL = 1;
export const CONNECT_TOKEN_PREFIX = "lhc_";
export const CONNECT_ACCOUNT_HEADER = "x-llmhub-connect-account";
export const CONNECT_HUB_HEADER = "x-llmhub-connect-hub";
export const CONNECT_VERSION_HEADER = "x-llmhub-connect-version";
export const CONNECT_STATE_PATH = `${CONNECT_PREFIX}/v1/state`;
export const CONNECT_USAGE_DAYS = 7;
export const CONNECT_MIN_CEILING = 10;
export const CONNECT_MAX_CEILING = 100;

const TOKEN_PATTERN = /^lhc_[A-Za-z0-9_-]{43}$/;
const INVITE_FRAGMENT = "connect=";

export function isConnectToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function hubOrigin(raw: string): string | null {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  if (url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function connectInvite(appUrl: string, token: string): string {
  return `${appUrl.replace(/\/+$/, "")}/#${INVITE_FRAGMENT}${token}`;
}

export function parseConnectInvite(raw: string): ConnectInvite | null {
  const text = raw.trim();
  const at = text.lastIndexOf(`#${INVITE_FRAGMENT}`);
  if (at <= 0) return null;
  const token = text.slice(at + INVITE_FRAGMENT.length + 1).trim();
  const url = hubOrigin(text.slice(0, at));
  return url && isConnectToken(token) ? { url, token } : null;
}

export function connectBaseUrl(hubUrl: string): string {
  return `${hubUrl.replace(/\/+$/, "")}${CONNECT_PREFIX}/v1`;
}

export function maskedAccount(account: string): string {
  const at = account.lastIndexOf("@");
  const name = at > 0 ? account.slice(0, at) : account;
  const shown = name.slice(0, Math.min(2, Math.max(1, name.length - 1)));
  return name ? `${shown}***${at > 0 ? account.slice(at) : ""}` : "";
}

const ACCOUNT_STATUSES: readonly ConnectAccountStatus[] = ["active", "paused", "expired"];

export function connectAccountStatus(value: string): ConnectAccountStatus {
  return ACCOUNT_STATUSES.find((status) => status === value) ?? "expired";
}
