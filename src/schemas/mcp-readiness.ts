import { z } from "zod";
import { MCP_RULE_ACCESS } from "@/schemas/mcp";

const id = z.string().trim().min(1).max(64);

export const mcpDiagnosisSubjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), id }),
  z.object({ kind: z.literal("member"), id }),
  z.object({ kind: z.literal("project"), id }),
  z.object({ kind: z.literal("key"), id }),
]);

export const mcpDiagnoseSchema = z.object({
  serverId: id,
  subject: mcpDiagnosisSubjectSchema,
});

export const mcpReadinessSchema = z
  .object({ serverIds: z.array(id).max(200).optional() })
  .default({});

export const mcpInstallationAccessSchema = z.object({
  companyAccess: z.enum(MCP_RULE_ACCESS).optional(),
});
