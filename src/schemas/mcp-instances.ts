import { z } from "zod";
import { normalizeBaseUrl } from "@/lib/mcp/base-url";
import { instanceSlugValid, MCP_INSTANCE_SLUG_MAX } from "@/lib/mcp/instance-slug";
import { authNameValid, MCP_AUTH_TYPES, MCP_STATIC_AUTH_TYPES } from "@/schemas/mcp";

const id = z.string().trim().min(1).max(64);

function controlFree(value: string): boolean {
  return ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

export const mcpInstanceSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(MCP_INSTANCE_SLUG_MAX)
  .refine(instanceSlugValid, { message: "invalid slug" });

const secret = z.string().max(4096).default("").refine(controlFree, { message: "invalid characters" });

const baseUrl = z.string().trim().max(2048).default("").transform(normalizeBaseUrl);

const instanceFields = {
  name: z.string().trim().min(1).max(80).refine(controlFree, { message: "invalid characters" }),
  slug: mcpInstanceSlugSchema.optional(),
  description: z.string().trim().max(500).default(""),
  enabled: z.boolean().default(true),
  baseUrl,
  authType: z.enum(MCP_AUTH_TYPES),
  authHeader: z.string().trim().max(64).default(""),
  secret,
  clearSecret: z.boolean().default(false),
};

function checkConnection(value: { baseUrl: string; authType: string; authHeader: string }, ctx: z.RefinementCtx) {
  if (value.baseUrl && !/^https?:\/\//.test(value.baseUrl)) {
    ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "invalid url" });
  }
  if (value.authHeader && !authNameValid(value.authType, value.authHeader)) {
    ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid name" });
  }
}

export const mcpInstanceCreateSchema = z
  .object({ serverId: id, orgId: id.nullable().default(null), ...instanceFields })
  .superRefine(checkConnection);

export const mcpInstanceUpdateSchema = z
  .object({ serverId: id, instanceId: id, ...instanceFields })
  .superRefine(checkConnection);

export const mcpInstanceTargetSchema = z.object({ serverId: id, instanceId: id });

export const mcpInstanceListSchema = z.object({ serverId: id, orgId: id.optional() });

const instanceDraftSchema = z
  .object({
    authType: z.enum(MCP_STATIC_AUTH_TYPES),
    authHeader: z.string().trim().max(64).default(""),
    secret,
    baseUrl,
  })
  .superRefine(checkConnection);

export const mcpInstanceTestSchema = z
  .object({
    serverId: id,
    instanceId: id.optional(),
    orgId: id.nullable().default(null),
    draft: instanceDraftSchema.optional(),
  })
  .refine((value) => Boolean(value.instanceId || value.draft), { message: "instance or draft required" });
