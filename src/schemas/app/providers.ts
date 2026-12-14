import { z } from "zod";
import { KNOWN_KINDS } from "@/lib/gateway/core";
import { ASSIGNMENT_SCOPES } from "@/lib/gateway/routing/account-access";
import {
  authFileImportSchema,
  cliProxyConnectionSchema,
  cliProxyImportSchema,
  NEW_MODEL_MODES,
  providerConcurrencySchema,
  providerPolicySchema,
  signInFileSchema,
  usageCeilingSchema,
  vertexTargetSchema,
} from "@/schemas/providers";
import { autoResetInputSchema } from "@/schemas/resets";
import { subAddLinkCreateSchema } from "@/schemas/sub-add";
import { bodyOf, idParam } from "@/schemas/app/strict";

const kind = z.string().refine((value) => KNOWN_KINDS.has(value), "unknown provider kind");
const name = z.string().trim().max(120);
const baseUrl = z.string().trim().max(2000);
const apiKey = z.string().trim().max(16384);
const signIn = z.string().min(1).max(65536);

const optionalFields = {
  signIn: signIn.optional(),
  policy: providerPolicySchema.strict().optional(),
  vertex: vertexTargetSchema.optional(),
  internal: z.boolean().optional(),
  newModels: z.enum(NEW_MODEL_MODES).optional(),
  concurrency: providerConcurrencySchema.optional(),
  usageCeiling: usageCeilingSchema.optional(),
};

export const providerCreateBodySchema = z
  .object({ kind, name: name.default(""), baseUrl: baseUrl.default(""), apiKey: apiKey.default(""), ...optionalFields })
  .strict();

export const providerUpdateBodySchema = z
  .object({ name: name.min(1), baseUrl, apiKey, enabled: z.boolean().optional(), ...optionalFields })
  .strict();

export const providerImportBodySchema = z
  .object({
    models: z.array(z.string().trim().min(1).max(200)).max(500),
    strategy: z.string().trim().max(64).optional(),
  })
  .strict();

export const providerRelinkSchema = z.object({ signIn }).strict();

export const resetRedeemSchema = z.object({ choice: z.string().max(64).optional() }).strict();

export const assignmentsSchema = z
  .object({
    restricted: z.boolean(),
    targets: z.array(z.object({ scope: z.enum(ASSIGNMENT_SCOPES), id: idParam }).strict()).max(500),
  })
  .strict();

export const healthQuerySchema = z.object({ minutes: z.coerce.number().int().min(1).max(10_080).optional() }).strict();

export const signInStartSchema = z.object({ kind: z.string().trim().min(1).max(32) }).strict();

export const signInPollSchema = z
  .object({ ticket: z.string().min(1).max(65536), interval: z.number().min(0).max(600) })
  .strict();

export const signInCompleteSchema = z
  .object({ ticket: z.string().min(1).max(65536), code: z.string().trim().min(1).max(4096) })
  .strict();

export const signInFileBodySchema = signInFileSchema.strict();

export const authFilesBodySchema = z.object({ files: authFileImportSchema }).strict();

export const cliProxyFilesBodySchema = bodyOf(cliProxyConnectionSchema);

export const cliProxyImportBodySchema = bodyOf(cliProxyImportSchema);

export const routingParamsSchema = z.object({ kind: z.string().regex(/^[a-z0-9_]{1,32}$/) }).strict();

export const routingStrategySchema = z.object({ strategy: z.string().trim().min(1).max(64) }).strict();

export const autoResetBodySchema = bodyOf(autoResetInputSchema, ["kind"]);

export const kickoffSchema = z.object({ model: z.string().trim().max(200) }).strict();

export const cooldownResetSchema = z
  .object({ id: z.string().trim().min(1).max(200), scope: z.enum(["endpoint", "account"]) })
  .strict();

export const kickoffTestSchema = z
  .object({ model: z.string().max(200), lastAttempt: z.number().int().nonnegative().nullable() })
  .strict();

export const refreshCapSchema = z.object({ cap: z.number().int() }).strict();

export const apiFallbackSchema = z.object({ enabled: z.boolean() }).strict();

export const keyConcurrencySchema = z.object({ limit: z.number().int() }).strict();

export const antigravitySchema = z.object({ clientSecret: z.string().max(512) }).strict();

export const subAddLinkBodySchema = bodyOf(subAddLinkCreateSchema);
