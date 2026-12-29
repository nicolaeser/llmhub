import { z } from "zod";
import { CACHE_STATS_RANGES, CACHE_TTL_MAX_SECONDS, SEMANTIC_THRESHOLD_MIN } from "@/lib/gateway/cache/cache-settings";
import { BACKUP_INTERVALS_HOURS, BACKUP_RETENTION_MAX_DAYS } from "@/lib/backup/options";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { MAX_ALERT_EMAILS, MAX_ALERT_WEBHOOKS, WEBHOOK_EVENTS, WEBHOOK_FORMATS } from "@/lib/alerts/events";
import { vectorDefaultsSchema } from "@/schemas/rag";
import { MAX_ALLOWED_DOMAINS, MAX_ROLE_MAPPINGS, OIDC_PROVIDER_IDS, trimIssuer } from "@/lib/auth/oidc-presets";
import { hasPlaceholder, S3_ADDRESSING, S3_PRESET_IDS } from "@/lib/s3/presets";
import {
  ARCHIVE_DATASETS,
  ARCHIVE_FORMATS,
  ARCHIVE_LOCK_MODES,
  ARCHIVE_PASSWORD_MAX,
  ARCHIVE_PREFIX_MAX,
  ARCHIVE_PREFIX_PATTERN,
} from "@/lib/compliance-archive/options";
import { RETENTION_MAX_DAYS } from "@/lib/settings/retention-defaults";
import { JEV_SOURCES } from "@/lib/gateway/catalog/jev-source";

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const optionalUrl = z
  .string()
  .trim()
  .max(500)
  .refine((value) => !value || isHttpUrl(value), "must be an http(s) URL");

const issuerUrl = optionalUrl.transform(trimIssuer);

const text = z.string().trim().max(200);

const roleId = z.string().trim().max(64);

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/);

export const generalSettingsSchema = z.object({
  registration_enabled: z.boolean(),
  update_check: z.boolean(),
});

export const oidcSettingsSchema = z.object({
  enabled: z.boolean(),
  provider: z.enum(OIDC_PROVIDER_IDS),
  issuer: issuerUrl,
  client_id: text,
  scopes: z
    .string()
    .trim()
    .max(500)
    .regex(/^[\x21\x23-\x5B\x5D-\x7E ]*$/),
  groups_claim: z.string().trim().max(200),
  role_mappings: z.array(z.object({ group: z.string().trim().min(1).max(256), role_id: roleId.min(1) })).max(MAX_ROLE_MAPPINGS),
  default_role_id: roleId,
  default_org_id: roleId,
  allowed_domains: z.array(domain).max(MAX_ALLOWED_DOMAINS),
  sso_only: z.boolean(),
  display_name: z.string().trim().max(60),
  app_roles: z.boolean(),
});

export const IDENTITY_PROVIDER_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const providerId = z.string().trim().min(1).max(64);

export const identityProviderSchema = z.object({
  name: z.string().trim().min(1).max(60),
  slug: z.string().trim().toLowerCase().regex(IDENTITY_PROVIDER_SLUG),
  preset: z.enum(OIDC_PROVIDER_IDS),
  issuer: issuerUrl.refine(Boolean),
  client_id: text.refine(Boolean),
  client_secret: z.string().trim().max(2000),
  clear_client_secret: z.boolean(),
  scopes: oidcSettingsSchema.shape.scopes,
  groups_claim: oidcSettingsSchema.shape.groups_claim,
  role_mappings: oidcSettingsSchema.shape.role_mappings,
  default_role_id: roleId,
  default_org_id: roleId,
  org_id: roleId,
  domains: z.array(domain).max(MAX_ALLOWED_DOMAINS),
  show_on_login: z.boolean(),
  enabled: z.boolean(),
  sso_only: z.boolean(),
  role_fields_touched: z.boolean(),
});

export const identityProviderUpdateSchema = identityProviderSchema.extend({ id: providerId });

export const identityProviderRefSchema = z.object({ id: providerId }).strict();

export const identityProviderToggleSchema = z.object({ id: providerId, enabled: z.boolean() }).strict();

export const appRolesModeSchema = z.object({ id: providerId, on: z.boolean() }).strict();

export const scimTokenRequestSchema = z.object({ id: providerId, code: z.string().trim().min(1).max(64) }).strict();

export const ssoDiscoverySchema = z.object({
  email: z.string().trim().toLowerCase().max(320).email(),
  return: z.string().max(2000).optional(),
});

export const storageSettingsSchema = z.object({
  preset: z.enum(S3_PRESET_IDS),
  bucket: z
    .string()
    .trim()
    .max(255)
    .regex(/^[A-Za-z0-9._-]*$/),
  region: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9_-]*$/),
  endpoint: optionalUrl.refine((value) => !hasPlaceholder(value), "replace the placeholder"),
  prefix: text,
  addressing: z.enum(S3_ADDRESSING),
  public_base_url: optionalUrl,
});

export const jevSettingsInputSchema = z.object({
  enabled: z.boolean(),
  source: z.enum(JEV_SOURCES).optional(),
  model: z
    .string()
    .trim()
    .max(120)
    .regex(/^[\w.~:/-]*$/),
  alias: z.string().trim().max(200).optional(),
  base_url: z.string().trim().max(500).optional(),
  internal: z.boolean().optional(),
  api_key: z.string().trim().max(500),
  clear_api_key: z.boolean(),
});

export const catalogSettingsSchema = z.object({
  catalog_auto_routes: z.boolean(),
  catalog_min_confidence: z.number().min(0.5).max(1),
  catalog_jev: jevSettingsInputSchema,
  vector_stores: vectorDefaultsSchema,
});

export const issuerCheckSchema = z.object({ issuer: issuerUrl.refine(Boolean) });

export const alertWebhooksSchema = z
  .array(
    z.object({
      id: z.string().trim().max(64).nullable(),
      url: z.string().trim().max(500).refine(isHttpUrl, "must be an http(s) URL"),
      secret: z.string().trim().max(500),
      clearSecret: z.boolean(),
      format: z.enum(WEBHOOK_FORMATS),
      events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
    }),
  )
  .max(MAX_ALERT_WEBHOOKS);

export const alertRecipientSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .refine((value) => value.includes("@") && !/[\s,;<>"]/.test(value));

export const alertEmailsSchema = z
  .object({
    recipients: z
      .array(alertRecipientSchema)
      .transform((list) => [...new Set(list)])
      .pipe(z.array(z.string()).max(MAX_ALERT_EMAILS)),
    events: z.array(z.enum(WEBHOOK_EVENTS)),
  })
  .refine((emails) => !emails.recipients.length || emails.events.length > 0, { path: ["events"] });

export const semanticCacheSchema = z
  .object({
    enabled: z.boolean(),
    model: text.transform(modelAlias),
    threshold: z.number().min(SEMANTIC_THRESHOLD_MIN).max(1),
  })
  .refine((semantic) => !semantic.enabled || Boolean(semantic.model), { path: ["model"] });

export const cacheSettingsSchema = z.object({
  cacheTtlSeconds: z.number().int().min(0).max(CACHE_TTL_MAX_SECONDS).optional(),
  semantic: semanticCacheSchema.optional(),
});

export const cacheStatsSchema = z.object({
  days: z.union(CACHE_STATS_RANGES.map((days) => z.literal(days))),
});

export const complianceArchiveInputSchema = z.object({
  enabled: z.boolean(),
  datasets: z.array(z.enum(ARCHIVE_DATASETS)).max(ARCHIVE_DATASETS.length),
  format: z.enum(ARCHIVE_FORMATS),
  password: z.string().max(ARCHIVE_PASSWORD_MAX),
  age_recipient: z.string().trim().max(2048).optional(),
  clearPassword: z.boolean(),
  include_content: z.boolean(),
  bucket: z
    .string()
    .trim()
    .max(255)
    .regex(/^[A-Za-z0-9._-]*$/),
  prefix: z.string().trim().max(ARCHIVE_PREFIX_MAX).regex(ARCHIVE_PREFIX_PATTERN),
  retention_days: z.number().int().min(0).max(RETENTION_MAX_DAYS),
  lock_mode: z.enum(ARCHIVE_LOCK_MODES),
});

export const backupSettingsInputSchema = z.object({
  enabled: z.boolean(),
  interval_hours: z.number().refine((value) => BACKUP_INTERVALS_HOURS.some((hours) => hours === value)),
  retention_days: z.number().int().min(1).max(BACKUP_RETENTION_MAX_DAYS),
  include_content: z.boolean(),
  storage: storageSettingsSchema.omit({ public_base_url: true }),
  access_key_id: z.string().trim().max(256),
  secret_access_key: z.string().trim().max(1_024),
});
