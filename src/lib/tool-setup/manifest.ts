import { z } from "zod";
import { API_PREFIX, SUBSCRIPTION_PREFIX } from "@/lib/gateway/api-paths";

export const SETUP_TOOLS = [
  "claudeCode",
  "codex",
  "opencode",
  "cursor",
  "cline",
  "continue",
  "zed",
  "vscode",
  "gemini",
  "claudeDesktop",
] as const;

export type SetupTool = (typeof SETUP_TOOLS)[number];

export const SETUP_MODES = ["llm", "mcp", "combined"] as const;
export type SetupMode = (typeof SETUP_MODES)[number];

export const SETUP_SHELLS = ["sh", "ps1"] as const;
export type SetupShell = (typeof SETUP_SHELLS)[number];

export const SETUP_ROUTES = ["api", "subscription"] as const;
export type SetupRoute = (typeof SETUP_ROUTES)[number];

export const SETUP_MCP_AUTH = ["oauth", "token", "apiKey"] as const;
export type SetupMcpAuth = (typeof SETUP_MCP_AUTH)[number];

export const SETUP_TICKET_PREFIX = "lhs_";
export const MCP_OPT_OUT_HEADER = "X-LLMHub-MCP";
export const SETUP_KEY_PLACEHOLDER = "sk-hub-YOUR_API_KEY";
export const SETUP_TOKEN_PLACEHOLDER = "sk-mcp-YOUR_TOKEN";
export const SETUP_MODEL_PLACEHOLDER = "model-name";

const ORIGIN_MAX = 256;
const SECRET_MAX = 512;
const MODEL_MAX = 160;
const MAX_MODELS = 200;
const MAX_MCP_ENTRIES = 50;

function validHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function normalizeOrigin(value: string): string {
  return new URL(value).origin;
}

export function isSetupTool(value: string): value is SetupTool {
  return (SETUP_TOOLS as readonly string[]).includes(value);
}

export function isSetupShell(value: string): value is SetupShell {
  return value === "sh" || value === "ps1";
}

export function isSetupTicket(token: string): boolean {
  return token.startsWith(SETUP_TICKET_PREFIX) && token.length > SETUP_TICKET_PREFIX.length;
}

export function setupGatewayUrls(origin: string, route: SetupRoute) {
  const clean = normalizeOrigin(origin);
  const root = `${clean}${route === "subscription" ? SUBSCRIPTION_PREFIX : API_PREFIX}`;
  return { openai: `${root}/v1`, anthropic: root, models: `${root}/v1/models` };
}

export const setupToolSchema = z.enum(SETUP_TOOLS);
export const setupModeSchema = z.enum(SETUP_MODES);
export const setupShellSchema = z.enum(SETUP_SHELLS);
export const setupRouteSchema = z.enum(SETUP_ROUTES);
export const setupMcpAuthSchema = z.enum(SETUP_MCP_AUTH);

export const setupLlmSchema = z.object({
  route: setupRouteSchema,
  origin: z
    .string()
    .trim()
    .min(1)
    .max(ORIGIN_MAX)
    .refine(validHttpUrl, "Invalid origin")
    .transform(normalizeOrigin),
  apiKey: z.string().trim().max(SECRET_MAX).optional(),
  model: z.string().trim().max(MODEL_MAX).optional(),
  models: z.array(z.string().trim().min(1).max(MODEL_MAX)).max(MAX_MODELS).optional(),
  disableGatewayMcp: z.boolean(),
});

export const setupMcpEntrySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/),
  title: z.string().trim().min(1).max(120),
  url: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine(validHttpUrl, "Invalid MCP URL"),
});

export const setupMcpSchema = z.object({
  auth: setupMcpAuthSchema,
  token: z.string().trim().max(SECRET_MAX).optional(),
  entries: z.array(setupMcpEntrySchema).min(1).max(MAX_MCP_ENTRIES),
});

export const setupPlanSchema = z
  .object({
    tool: setupToolSchema,
    mode: setupModeSchema,
    llm: setupLlmSchema.optional(),
    mcp: setupMcpSchema.optional(),
  })
  .superRefine((plan, ctx) => {
    if ((plan.mode === "llm" || plan.mode === "combined") && !plan.llm) {
      ctx.addIssue({ code: "custom", path: ["llm"], message: "LLM settings required" });
    }
    if ((plan.mode === "mcp" || plan.mode === "combined") && !plan.mcp) {
      ctx.addIssue({ code: "custom", path: ["mcp"], message: "MCP settings required" });
    }
  });

export const setupMcpTargetRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("server"), serverId: z.string().trim().min(1).max(128) }),
  z.object({ kind: z.literal("kb"), storeId: z.string().trim().min(1).max(128).nullable() }),
  z.object({ kind: z.literal("system") }),
]);

export const setupTicketRequestSchema = z
  .object({
    tool: z.string().trim().min(1).max(64),
    mode: setupModeSchema,
    origin: z.string().trim().max(ORIGIN_MAX).optional(),
    llm: z
      .object({
        route: setupRouteSchema,
        apiKey: z.string().trim().max(SECRET_MAX).optional(),
        model: z.string().trim().max(MODEL_MAX).optional(),
        models: z.array(z.string().trim().min(1).max(MODEL_MAX)).max(MAX_MODELS).optional(),
        disableGatewayMcp: z.boolean().optional(),
      })
      .optional(),
    mcp: z
      .object({
        auth: setupMcpAuthSchema,
        token: z.string().trim().max(SECRET_MAX).optional(),
        targets: z.array(setupMcpTargetRefSchema).min(1).max(MAX_MCP_ENTRIES),
      })
      .optional(),
  })
  .superRefine((req, ctx) => {
    if ((req.mode === "llm" || req.mode === "combined") && !req.llm) {
      ctx.addIssue({ code: "custom", path: ["llm"], message: "LLM settings required" });
    }
    if ((req.mode === "mcp" || req.mode === "combined") && !req.mcp) {
      ctx.addIssue({ code: "custom", path: ["mcp"], message: "MCP settings required" });
    }
  });

export type SetupLlmPlan = z.infer<typeof setupLlmSchema>;
export type SetupMcpEntry = z.infer<typeof setupMcpEntrySchema>;
export type SetupMcpPlan = z.infer<typeof setupMcpSchema>;
export type SetupPlan = z.infer<typeof setupPlanSchema>;
export type SetupMcpTargetRef = z.infer<typeof setupMcpTargetRefSchema>;
export type SetupTicketRequest = z.infer<typeof setupTicketRequestSchema>;

export type ConnectMcpTarget =
  | { id: string; kind: "server"; serverId: string; name: string; title: string; path: string }
  | { id: string; kind: "kb"; storeId: string | null; name: string; title: string; path: string }
  | { id: string; kind: "system"; name: string; title: string; path: string };

export type CreatedSetupTicket = {
  ticket: string;
  expiresAt: string;
  commandSh: string;
  commandPs1: string;
  scriptSh: string;
  scriptPs1: string;
};
