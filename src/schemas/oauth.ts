import { z } from "zod";
import { MAX_REDIRECT_URI_LENGTH, validRedirectUri } from "@/lib/oauth/redirect-uri";

const MAX_REDIRECT_URIS = 10;
const optionalHttpsUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => value === "" || (URL.canParse(value) && new URL(value).protocol === "https:"), "https URL required")
  .optional();

export const clientMetadataSchema = z.object({
  redirect_uris: z
    .array(z.string().max(MAX_REDIRECT_URI_LENGTH).refine(validRedirectUri, "invalid redirect URI"))
    .min(1)
    .max(MAX_REDIRECT_URIS),
  client_name: z.string().trim().max(200).optional(),
  client_uri: optionalHttpsUrl,
  logo_uri: optionalHttpsUrl,
  token_endpoint_auth_method: z.string().max(64).optional(),
  grant_types: z.array(z.string().max(64)).max(10).optional(),
  response_types: z.array(z.string().max(64)).max(10).optional(),
  scope: z.string().max(512).optional(),
  software_id: z.string().trim().max(200).optional(),
  software_version: z.string().trim().max(100).optional(),
});

export const metadataDocumentSchema = clientMetadataSchema.extend({
  client_id: z.string().max(2048),
});

export const consentRequestSchema = z.object({
  request: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export const consentApproveSchema = consentRequestSchema.extend({
  keyId: z.string().trim().max(64).default(""),
  newKeyAlias: z.string().trim().max(200).default(""),
  readOnly: z.boolean().default(false),
});

export const oauthIdSchema = z.object({ id: z.string().trim().min(1).max(2048) });

export const oauthSettingsSchema = z.object({
  enabled: z.boolean(),
  registration: z.boolean(),
});

export const companyOAuthSchema = z.object({
  orgId: z.string().trim().min(1).max(64),
  enabled: z.boolean(),
});
