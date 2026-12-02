import { z } from "zod";
import { MAX_KNOWLEDGE_SERVER_STORES, mcpTokenTargetSchema } from "@/schemas/mcp";

export const oauthRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{32}$/);

export const oauthConsentServersSchema = z.object({
  requestId: oauthRequestIdSchema,
  target: mcpTokenTargetSchema,
});

export const oauthConsentDecisionSchema = z.object({
  requestId: oauthRequestIdSchema,
  target: mcpTokenTargetSchema,
  servers: z
    .array(z.object({ id: z.string().min(1).max(64), access: z.enum(["read", "write", "all"]) }))
    .max(200),
  knowledgeBases: z.array(z.string().trim().min(1).max(64)).max(MAX_KNOWLEDGE_SERVER_STORES).default([]),
  systemPermissions: z.array(z.string().min(1).max(64)).max(100).default([]),
  lifetimeDays: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90), z.literal(365)]),
});

export const oauthGrantIdSchema = z.string().min(1).max(64);
