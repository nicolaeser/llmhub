import { createCipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { env } from "@/lib/env";

export const OLD_APP_SECRET = "old-app-secret-bbbbbbbbbbbbbbbbbbbbbbb";

export function subkeyOf(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "llmhub", purpose, 32));
}

export function sealWith(secret: string, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkeyOf(secret, "data"), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `enc1:${Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64")}`;
}

export function sessionCookieWith(secret: string, token: string): string {
  const signature = createHmac("sha256", subkeyOf(secret, "signing").toString("hex")).update(`session:${token}`).digest("hex");
  return `${token}.${signature}`;
}

export function recoveryHashWith(secret: string, code: string): string {
  return createHmac("sha256", subkeyOf(secret, "data")).update(`recovery-code:${code}`).digest("hex");
}

export async function withPreviousSecret<T>(secret: string, run: () => T | Promise<T>): Promise<T> {
  env.APP_SECRET_PREVIOUS.push(secret);
  try {
    return await run();
  } finally {
    env.APP_SECRET_PREVIOUS.splice(env.APP_SECRET_PREVIOUS.lastIndexOf(secret), 1);
  }
}
