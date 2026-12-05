import { z } from "zod";
import { passwordSignInSchema } from "@/schemas/auth";

const challengeToken = z.string().regex(/^[0-9a-f]{64}$/);

export function printable(value: string): boolean {
  return [...value].every((char) => {
    const point = char.codePointAt(0) ?? 0;
    return point >= 0x20 && point !== 0x7f;
  });
}

export const displayText = (max: number) =>
  z.string().trim().min(1).max(max).refine(printable, "control characters are not allowed");

const code = z.string().trim().min(1).max(32);

export const appDeviceSchema = z
  .object({
    name: displayText(64),
    platform: z.enum(["ios", "android", "web"]),
    installationId: z.uuid(),
    appVersion: displayText(32),
  })
  .strict();

export const appPasswordSignInSchema = passwordSignInSchema;

export const appChallengeSchema = z.object({ challengeToken }).strict();

export const appSecondFactorSchema = z
  .object({ challengeToken, method: z.enum(["totp", "recovery"]), code, device: appDeviceSchema })
  .strict();

export const appEnrollmentConfirmSchema = z.object({ challengeToken, code, device: appDeviceSchema }).strict();

export const appPasswordChangeSchema = z
  .object({ challengeToken, password: z.string().min(1).max(256), device: appDeviceSchema })
  .strict();

export const appWorkspaceSchema = z.object({ orgId: z.string().trim().min(1).max(64).nullable() }).strict();

export const emptyBodySchema = z.object({}).strict();

export const printableText = (max: number) =>
  z.string().min(1).max(max).refine(printable, "control characters are not allowed");

export const appForgotPasswordSchema = z.object({ email: z.string().max(320) }).strict();

export const appSsoDiscoverySchema = z.object({ email: z.string().max(320) }).strict();

export const appRegisterSchema = z
  .object({ username: z.string().max(64), email: z.string().max(320), password: z.string().max(256) })
  .strict();
