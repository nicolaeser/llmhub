import "server-only";
import { generateSecret, NobleCryptoPlugin, ScureBase32Plugin, TOTP } from "otplib";
import QRCode from "qrcode";
import { AuthError } from "@/lib/auth/errors";
import { open, seal } from "@/lib/crypto";
import type { TotpCredential } from "@/types/security";

const TOTP_ISSUER = "LLM Hub";
const TOTP_PERIOD_SECONDS = 30;

const options = {
  period: TOTP_PERIOD_SECONDS,
  digits: 6,
  crypto: new NobleCryptoPlugin(),
  base32: new ScureBase32Plugin(),
} as const;

const totp = {
  sha256: new TOTP({ ...options, algorithm: "sha256" }),
  sha1: new TOTP({ ...options, algorithm: "sha1" }),
};

export function newTotpSecret(): string {
  return generateSecret({ length: 32 });
}

export function sealTotpSecret(userId: string, secret: string): string {
  return seal(`v2:${userId}:${secret}`);
}

export function openTotpSecret(userId: string, sealed: string): TotpCredential {
  const value = open(sealed);
  const current = `v2:${userId}:`;
  const legacy = `v1:${userId}:`;
  if (value.startsWith(current)) return { secret: value.slice(current.length), algorithm: "sha256" };
  if (value.startsWith(legacy)) return { secret: value.slice(legacy.length), algorithm: "sha1" };
  throw new AuthError("TWO_FACTOR_CHANGED");
}

export async function totpEnrollment(label: string, secret: string) {
  const uri = totp.sha256.toURI({ issuer: TOTP_ISSUER, label, secret });
  const qrDataUrl = await QRCode.toDataURL(uri, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 240,
  });
  return { secret, uri, qrDataUrl };
}

export async function matchTotp(
  { secret, algorithm }: TotpCredential,
  code: string,
  lastTimeStep: number | null,
  epoch?: number,
): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  try {
    const result = await totp[algorithm].verify(code, {
      secret,
      epochTolerance: TOTP_PERIOD_SECONDS,
      ...(lastTimeStep === null ? {} : { afterTimeStep: lastTimeStep }),
      ...(epoch === undefined ? {} : { epoch }),
    });
    return result.valid ? result.timeStep : null;
  } catch {
    return null;
  }
}
