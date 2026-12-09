import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const EMBED_TOKEN_PREFIX = "lhw_";
export const EMBED_PATH = "/embed";
const EMBED_TOKEN_PATTERN = /^lhw_[A-Za-z0-9_-]{43}$/;

export function newEmbedToken(): { token: string; hash: string } {
  const token = `${EMBED_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, hash: embedTokenHash(token) };
}

export function isEmbedToken(value: unknown): value is string {
  return typeof value === "string" && EMBED_TOKEN_PATTERN.test(value);
}

export function embedTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sameTokenHash(stored: string, candidate: string): boolean {
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(candidate, "hex");
  return left.length === 32 && right.length === 32 && timingSafeEqual(left, right);
}

export function embedUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}${EMBED_PATH}/${token}`;
}
