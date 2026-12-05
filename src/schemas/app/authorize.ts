import { z } from "zod";
import { displayText, printableText } from "@/schemas/app/auth";
import { IDENTITY_PROVIDER_SLUG } from "@/schemas/settings";

export const APP_CALLBACK_URI = "llmhub://auth/callback";

const codeChallenge = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const state = printableText(128);

export const appAuthorizeQuerySchema = z
  .object({
    response_type: z.literal("code"),
    code_challenge: codeChallenge,
    code_challenge_method: z.literal("S256"),
    state,
    redirect_uri: z.literal(APP_CALLBACK_URI),
    method: z.enum(["sso", "browser"]),
    device_name: displayText(64),
    platform: z.enum(["ios", "android", "web"]),
    installation_id: z.uuid(),
    app_version: displayText(32),
    provider: z.string().regex(IDENTITY_PROVIDER_SLUG).optional(),
  })
  .strict();

export const appTokenSchema = z
  .object({
    grantType: z.literal("authorization_code"),
    code: z.string().min(1).max(256),
    codeVerifier: z.string().min(1).max(256),
  })
  .strict();

export const appRecheckSchema = z.object({ codeChallenge, state }).strict();
