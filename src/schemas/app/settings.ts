import { z } from "zod";
import {
  alertEmailsSchema,
  alertWebhooksSchema,
  cacheSettingsSchema,
  catalogSettingsSchema,
  jevSettingsInputSchema,
  backupSettingsInputSchema,
  complianceArchiveInputSchema,
  generalSettingsSchema,
  appRolesModeSchema,
  identityProviderSchema,
  identityProviderToggleSchema,
  identityProviderUpdateSchema,
  issuerCheckSchema,
  scimTokenRequestSchema,
  storageSettingsSchema,
} from "@/schemas/settings";
import { stepUpSchema } from "@/schemas/auth";
import { bodyOf } from "@/schemas/app/strict";

const days = z.number().int().min(0).max(36_500);
const amount = z.number().min(0).max(1_000_000_000);

export const generalSettingsBodySchema = bodyOf(generalSettingsSchema);

export const identityProviderParamsSchema = z.object({ id: z.string().trim().min(1).max(64) }).strict();

export const identityProviderBodySchema = bodyOf(identityProviderSchema);

export const identityProviderReplaceSchema = bodyOf(identityProviderUpdateSchema, ["id"]);

export const identityProviderEnabledSchema = bodyOf(identityProviderToggleSchema, ["id"]);

export const identityProviderAppRolesSchema = bodyOf(appRolesModeSchema, ["id"]);

export const identityProviderScimSchema = bodyOf(scimTokenRequestSchema, ["id"]);

export const issuerCheckBodySchema = bodyOf(issuerCheckSchema);

export const scimStepUpSchema = bodyOf(stepUpSchema);

export const storageSettingsBodySchema = bodyOf(storageSettingsSchema);

export const loggingSettingsSchema = z
  .object({
    alertWebhooks: alertWebhooksSchema,
    alertRules: z
      .object({
        spendAnomalyFactor: amount,
        spendAnomalyMinCost: amount,
        keyExpiryWarningDays: days,
        errorRatePercent: z.number().min(0).max(100),
        trafficWindowMinutes: z.number().int().min(0).max(100_000),
        trafficMinRequests: z.number().int().min(0).max(1_000_000_000),
        latencyP95Ms: z.number().int().min(0).max(10_000_000),
        latencyFactor: amount,
      })
      .strict(),
    alertEmails: alertEmailsSchema,
    logRetentionDays: days,
    spendRetentionDays: days,
    usageRetentionDays: days,
    auditRetentionDays: days,
    securityRetentionDays: days,
    objectRetentionDays: days,
    fileRetentionDays: days,
    docsRetentionDays: days.optional(),
    contentRetentionDays: days,
    contentMaxGb: amount.optional(),
    logArchive: z.boolean(),
    logContent: z.boolean(),
    logAttachments: z.boolean().optional(),
  })
  .strict();

export const cacheSettingsBodySchema = bodyOf(cacheSettingsSchema);

export const cacheStatsQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(366) }).strict();

export const catalogSettingsBodySchema = bodyOf(catalogSettingsSchema);

export const jevConnectionTestBodySchema = bodyOf(jevSettingsInputSchema);

export const labelKeysBodySchema = z.object({ keys: z.array(z.string().max(200)).max(100) }).strict();

export const complianceArchiveBodySchema = bodyOf(complianceArchiveInputSchema);

export const backupSettingsBodySchema = bodyOf(backupSettingsInputSchema);

export const mobileAppSettingsSchema = z
  .object({
    enabled: z.boolean(),
    push: z.boolean(),
    backgroundVerification: z.boolean(),
    allowedRoleIds: z.array(z.string().trim().min(1).max(64)).max(200).nullable(),
    pushDetail: z.enum(["full", "minimal"]),
    requireAppLock: z.boolean(),
    lockAfterSeconds: z.number().int().min(60).max(3600),
    expoAccessToken: z.string().max(512).nullable().optional(),
  })
  .strict();
