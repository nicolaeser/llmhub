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
import { buildRetrySchema, buildReuseSchema, buildServerSchema } from "@/schemas/mcp-build";
import { mcpInstanceCreateSchema, mcpInstanceTestSchema, mcpInstanceUpdateSchema } from "@/schemas/mcp-instances";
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

export const instanceParamsSchema = z.object({ id: idParam, instanceId: idParam }).strict();

export const mcpInstanceListQuerySchema = z.object({ orgId: idParam.optional() }).strict();

export const mcpInstanceCreateBodySchema = bodyOf(mcpInstanceCreateSchema, ["serverId"]);

export const mcpInstanceUpdateBodySchema = bodyOf(mcpInstanceUpdateSchema, ["serverId", "instanceId"]);

export const mcpInstanceProbeBodySchema = z
  .object({ orgId: mcpInstanceTestSchema.shape.orgId, draft: mcpInstanceTestSchema.shape.draft.unwrap() })
  .strict();

export const mcpInstanceTestBodySchema = z.object({ draft: mcpInstanceTestSchema.shape.draft }).strict();

export const buildReuseBodySchema = bodyOf(buildReuseSchema, ["serverId"]);

export const buildRetryBodySchema = bodyOf(buildRetrySchema, ["id"]);

export const buildServerBodySchema = bodyOf(
  z.object({
    ...hostedServerSchema.shape,
    tools: buildServerSchema.shape.tools,
    actions: buildServerSchema.shape.actions,
  }),
);

export const buildExtendBodySchema = bodyOf(
  z.object({ tools: buildServerSchema.shape.tools, actions: buildServerSchema.shape.actions }),
);
