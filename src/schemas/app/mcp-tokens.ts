import { z } from "zod";
import { keyMcpAccessSchema, mcpTokenCreateSchema } from "@/schemas/mcp";
import { bodyOf, idParam } from "@/schemas/app/strict";

export const mcpTokenTargetQuerySchema = z
  .object({
    kind: z.enum(["self", "member", "project"]),
    id: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === "self" && value.id !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "self takes no id",
      });
    if (value.kind !== "self" && value.id === undefined)
      ctx.addIssue({ code: "custom", path: ["id"], message: "id is required" });
  });

export const mcpTokenCreateBodySchema = bodyOf(mcpTokenCreateSchema);

export const mcpTokenParamsSchema = z
  .object({ id: z.string().trim().min(1).max(64) })
  .strict();

export const mcpTokenAccessBodySchema = z
  .object({ servers: keyMcpAccessSchema.shape.servers })
  .strict();

export const connectedAppParamsSchema = z.object({ id: idParam }).strict();

export function tokenTarget(query: z.infer<typeof mcpTokenTargetQuerySchema>) {
  return query.kind === "self"
    ? { kind: "self" as const }
    : { kind: query.kind, id: query.id ?? "" };
}
