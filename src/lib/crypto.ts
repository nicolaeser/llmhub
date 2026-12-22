import "server-only";
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { env } from "@/lib/env";
import type { DigestPurpose } from "@/types/auth";
import type { ResealResult, SecretPurpose } from "@/types/secrets";

const SEALED_PREFIX = "enc1:";
const SEALED_VALUES = /enc1:[A-Za-z0-9+/]+={0,2}/g;

const derive = (secret: string, purpose: SecretPurpose) => Buffer.from(hkdfSync("sha256", secret, "llmhub", purpose, 32));

const previousSecrets = () => [...new Set(env.APP_SECRET_PREVIOUS)].filter((secret) => secret !== env.APP_SECRET);

const subkey = (purpose: SecretPurpose) => derive(env.APP_SECRET, purpose);

export const previousSubkeys = (purpose: SecretPurpose) => previousSecrets().map((secret) => derive(secret, purpose));

const dataKey = () => subkey("data");

export const signingSecret = () => subkey("signing").toString("hex");

export const sessionSecrets = () => [signingSecret(), ...previousSubkeys("signing").map((key) => key.toString("hex"))];

export const updaterKey = () => subkey("updater");

export const backupKeys = () => [subkey("backup"), ...previousSubkeys("backup")];

export const backupKeyId = (key: Buffer) => createHmac("sha256", key).update("key-id").digest().subarray(0, 8);

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export const randomToken = () => randomBytes(32).toString("hex");

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function keyedDigest(purpose: DigestPurpose, value: string, key: Uint8Array = dataKey()): string {
  return createHmac("sha256", key).update(`${purpose}:${value}`).digest("hex");
}

export function seal(plain: string): string {
  if (!plain || plain.startsWith(SEALED_PREFIX)) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dataKey(), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return SEALED_PREFIX + Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
}

function decrypt(raw: Buffer, key: Buffer): string | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function sealedBytes(value: string): Buffer | null {
  const raw = Buffer.from(value.slice(SEALED_PREFIX.length), "base64");
  return raw.length < 29 ? null : raw;
}

function openWithPrevious(raw: Buffer): string | null {
  for (const key of previousSubkeys("data")) {
    const plain = decrypt(raw, key);
    if (plain !== null) return plain;
  }
  return null;
}

export function open(value: string): string {
  if (!value.startsWith(SEALED_PREFIX)) return value;
  const raw = sealedBytes(value);
  if (!raw) return "";
  return decrypt(raw, dataKey()) ?? openWithPrevious(raw) ?? "";
}

export function reseal(value: string): ResealResult {
  if (!value.startsWith(SEALED_PREFIX)) return { state: "current", value };
  const raw = sealedBytes(value);
  if (raw && decrypt(raw, dataKey()) !== null) return { state: "current", value };
  const plain = raw && openWithPrevious(raw);
  return plain ? { state: "resealed", value: seal(plain) } : { state: "unreadable", value };
}

export function resealText(text: string): { value: string; resealed: number; unreadable: number } {
  let resealed = 0;
  let unreadable = 0;
  const value = text.replace(SEALED_VALUES, (sealed) => {
    const result = reseal(sealed);
    if (result.state === "resealed") resealed += 1;
    if (result.state === "unreadable") unreadable += 1;
    return result.value;
  });
  return { value, resealed, unreadable };
}
