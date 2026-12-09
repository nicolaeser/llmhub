import { z } from "zod";
import {
  guardrailPolicySchema,
  piiDetectorSettingsSchema,
  piiModelTestSchema,
  piiPolicySchema,
  policyOverrideSchema,
  policyScopeSchema,
  policyTestSchema,
} from "@/schemas/guardrails";
import { featureModelTestSchema } from "@/schemas/models";
import { companyStoreSchema, updateCompanyStoreSchema } from "@/schemas/rag";
import { bodyOf, idParam } from "@/schemas/app/strict";

export const piiBodySchema = z
  .object({ policy: bodyOf(piiPolicySchema), detector: bodyOf(piiDetectorSettingsSchema).optional() })
  .strict();

export const guardrailPolicyBodySchema = bodyOf(guardrailPolicySchema);

export const overrideParamsSchema = z.object({ scope: policyScopeSchema, id: idParam }).strict();

export const overrideBodySchema = bodyOf(policyOverrideSchema, ["scope", "id"]);

export const policyTestBodySchema = bodyOf(policyTestSchema);

export const piiModelTestBodySchema = bodyOf(piiModelTestSchema);

export const featureModelTestBodySchema = bodyOf(featureModelTestSchema);

export const knowledgeCreateSchema = bodyOf(companyStoreSchema);

export const knowledgeUpdateSchema = bodyOf(updateCompanyStoreSchema, ["id"]);

export const knowledgeFileParamsSchema = z.object({ id: idParam, fileId: idParam }).strict();
