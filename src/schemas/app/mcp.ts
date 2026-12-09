import { z } from "zod";
import {
  builderModelSchema,
  hostedServerSchema,
  mcpAssignmentsSchema,
  mcpInstallationSchema,
  mcpPermissionsSchema,
  mcpProbeSchema,
  mcpServerInputSchema,
  mediaServerSchema,
} from "@/schemas/mcp";
import { bodyOf, idParam } from "@/schemas/app/strict";

export const mcpServerBodySchema = bodyOf(mcpServerInputSchema);

export const hostedServerBodySchema = bodyOf(hostedServerSchema);

export const mediaServerBodySchema = bodyOf(mediaServerSchema);

export const mcpProbeBodySchema = bodyOf(mcpProbeSchema);

export const builderModelBodySchema = z.object({ model: builderModelSchema }).strict();

export const mcpEnabledSchema = z.object({ enabled: z.boolean() }).strict();

export const mcpTemplateBodySchema = z.object({ template: z.boolean() }).strict();

export const mcpAssignmentsBodySchema = bodyOf(mcpAssignmentsSchema, ["serverId"]);

export const mcpTargetsQuerySchema = z.object({ orgId: idParam.optional() }).strict();

export const mcpPermissionsBodySchema = bodyOf(mcpPermissionsSchema, ["serverId"]);

export const mcpInstallationBodySchema = bodyOf(mcpInstallationSchema, ["serverId", "orgId"]);

export const installationParamsSchema = z.object({ id: idParam, companyId: idParam }).strict();
