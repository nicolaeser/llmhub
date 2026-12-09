import { frameAncestors } from "@/lib/embed/origins";

export const EMBED_CACHE_SECONDS = 15;
export const EMBED_POLL_SECONDS = 30;

export type EmbedResponseKind =
  | { kind: "document"; nonce: string; origins: readonly string[] }
  | { kind: "preview"; nonce: string }
  | { kind: "data" }
  | { kind: "missing" }
  | { kind: "limited"; retryAfter: number };

const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=()";

function documentPolicy(nonce: string, ancestors: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors}`,
  ].join("; ");
}

export function embedHeaders(input: EmbedResponseKind): Record<string, string> {
  const common: Record<string, string> = {
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow, noarchive",
    "x-content-type-options": "nosniff",
    "permissions-policy": PERMISSIONS_POLICY,
  };
  switch (input.kind) {
    case "document":
      return {
        ...common,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": documentPolicy(input.nonce, frameAncestors(input.origins)),
        "cache-control": `private, max-age=${EMBED_CACHE_SECONDS}`,
        "cross-origin-resource-policy": "cross-origin",
        vary: "Accept-Language",
      };
    case "preview":
      return {
        ...common,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": documentPolicy(input.nonce, "'self'"),
        "cache-control": "no-store",
        "cross-origin-resource-policy": "same-origin",
        "x-frame-options": "SAMEORIGIN",
      };
    case "data":
      return {
        ...common,
        "content-type": "application/json; charset=utf-8",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "cache-control": `private, max-age=${EMBED_CACHE_SECONDS}`,
        "cross-origin-resource-policy": "same-origin",
      };
    case "missing":
      return {
        ...common,
        "content-type": "text/plain; charset=utf-8",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
      };
    case "limited":
      return {
        ...common,
        "content-type": "text/plain; charset=utf-8",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "cache-control": "no-store",
        "retry-after": String(input.retryAfter),
      };
  }
}
