import "server-only";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { digest, pkceChallenge } from "@/lib/crypto";
import {
  ACCESS_TOKEN_PREFIX,
  AUTHORIZATION_CODE_PREFIX,
  CLIENT_SECRET_PREFIX,
  REFRESH_TOKEN_PREFIX,
  REGISTERED_CLIENT_PREFIX,
} from "@/lib/oauth/constants";

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;

function opaque(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

export const newAccessToken = () => opaque(ACCESS_TOKEN_PREFIX);
export const newRefreshToken = () => opaque(REFRESH_TOKEN_PREFIX);
export const newAuthorizationCode = () => opaque(AUTHORIZATION_CODE_PREFIX);
export const newClientSecret = () => opaque(CLIENT_SECRET_PREFIX);
export const newRegisteredClientId = () => `${REGISTERED_CLIENT_PREFIX}${randomBytes(16).toString("base64url")}`;
export const newRequestId = () => randomBytes(24).toString("base64url");

function hasShape(token: string, prefix: string): boolean {
  return token.startsWith(prefix) && OPAQUE.test(token.slice(prefix.length));
}

export function isOAuthToken(token: string): boolean {
  return token.startsWith(ACCESS_TOKEN_PREFIX) || token.startsWith(REFRESH_TOKEN_PREFIX);
}

export const isAccessToken = (token: string) => hasShape(token, ACCESS_TOKEN_PREFIX);
export const isRefreshToken = (token: string) => hasShape(token, REFRESH_TOKEN_PREFIX);
export const isAuthorizationCode = (token: string) => hasShape(token, AUTHORIZATION_CODE_PREFIX);

export const tokenHash = (token: string) => digest(token);

export function validChallenge(challenge: string): boolean {
  return CHALLENGE.test(challenge);
}

export function verifierMatches(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier) || !validChallenge(challenge)) return false;
  return timingSafeEqual(Buffer.from(pkceChallenge(verifier)), Buffer.from(challenge));
}

export function secretMatches(secret: string, hash: string): boolean {
  if (!secret || !hash) return false;
  return timingSafeEqual(Buffer.from(digest(secret)), Buffer.from(hash));
}
