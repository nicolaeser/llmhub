import { z } from "zod";
import { normalizeBaseUrl } from "@/lib/mcp/base-url";
import { attributeFilterSchema } from "@/schemas/rag";
import type { McpRuleScope } from "@/types/mcp";

export const BUILDER_MODEL_KEY = "mcp_builder_model";
export const MCP_SCOPES = ["org", "team", "project", "member", "user", "key"] as const satisfies readonly McpRuleScope[];
export const MCP_ACTIONS = ["read", "write", "delete"] as const;
export const MCP_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const MCP_STATIC_AUTH_TYPES = ["none", "bearer", "basic", "header", "query"] as const;
export const MCP_AUTH_TYPES = [...MCP_STATIC_AUTH_TYPES, "oauth"] as const;
export const MCP_OAUTH_GRANTS = ["authorization_code", "client_credentials"] as const;
export const MCP_CREDENTIAL_MODES = ["shared", "company", "person"] as const;
export const MCP_CREDENTIAL_FALLBACKS = ["none", "company", "shared"] as const;
export const MCP_ACCESS_LEVELS = ["none", "read", "write", "all"] as const;
export const MCP_RULE_ACCESS = ["inherit", ...MCP_ACCESS_LEVELS] as const;
export const MCP_BUILDER_TEMPLATES = ["readonly", "writes", "full", "custom"] as const;
export const MAX_MCP_ASSIGNMENTS = 500;
export const MAX_HOSTED_TOOLS = 1_000;
export const MAX_BUILDER_DOCS = 600_000;

const RESERVED_HEADERS = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "transfer-encoding",
  "upgrade",
]);

const toolNames = z.array(z.string().trim().min(1).max(128)).max(200);

const accessRule = {
  access: z.enum(MCP_RULE_ACCESS),
  extraTools: toolNames.default([]),
  blockedTools: toolNames.default([]),
};

const PATH_PARAM = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
const AUTH_HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const AUTH_QUERY_NAME = /^[A-Za-z0-9_.~[\]-]{1,64}$/;

function hasControl(value: string): boolean {
  return [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

export function authUsesName(authType: string): boolean {
  return authType === "header" || authType === "basic" || authType === "query";
}

export function installedAuthName(
  authType: string,
  name: string,
  server: { authType: string; authHeader: string },
): string {
  if (!authUsesName(authType)) return "";
  return name || (server.authType === authType ? server.authHeader : "");
}

const URL_TOKEN_NAMES = new Set([
  "token",
  "access_token",
  "accesstoken",
  "auth",
  "auth_token",
  "authtoken",
  "api_token",
  "apitoken",
  "api_key",
  "apikey",
  "api-key",
  "x-api-key",
  "key",
  "secret",
]);

export function urlToken(raw: string): { name: string; value: string; url: string } | null {
  const text = raw.trim();
  if (!URL.canParse(text)) return null;
  const parsed = new URL(text);
  for (const [name, value] of parsed.searchParams) {
    if (!value || !URL_TOKEN_NAMES.has(name.toLowerCase()) || !AUTH_QUERY_NAME.test(name)) continue;
    parsed.searchParams.delete(name);
    return { name, value, url: parsed.toString() };
  }
  return null;
}

export function authNameValid(authType: string, value: string): boolean {
  const name = value.trim();
  if (authType === "header") return AUTH_HEADER_NAME.test(name);
  if (authType === "basic") return name.length > 0 && name.length <= 64 && !name.includes(":") && !hasControl(name);
  if (authType === "query") return AUTH_QUERY_NAME.test(name);
  return true;
}

export const hostedToolSchema = z
  .object({
    name: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
    title: z.string().trim().max(200).default(""),
    description: z.string().trim().max(2000).default(""),
    action: z.enum(MCP_ACTIONS),
    method: z.enum(MCP_HTTP_METHODS),
    path: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^\/(?!\/)(?!.*\.\.)[A-Za-z0-9._~{}:/[\]-]*$/),
    query: z.array(z.string().trim().regex(/^[A-Za-z0-9_.-]{1,64}$/)).max(50).default([]),
    inputSchema: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((tool, ctx) => {
    if (JSON.stringify(tool.inputSchema).length > 32_000) {
      ctx.addIssue({ code: "custom", path: ["inputSchema"], message: "schema too large" });
    }
    const properties =
      tool.inputSchema.properties && typeof tool.inputSchema.properties === "object"
        ? (tool.inputSchema.properties as Record<string, unknown>)
        : {};
    for (const match of tool.path.matchAll(PATH_PARAM)) {
      if (!properties[match[1]!]) ctx.addIssue({ code: "custom", path: ["path"], message: "missing path parameter" });
    }
  });

export const mcpDraftBaseSchema = z.object({
  name: z.string().trim().min(1).max(48),
  description: z.string().trim().max(500).default(""),
  baseUrl: z.string().trim().min(1).max(2048),
  internal: z.boolean().default(false),
  authType: z.enum(MCP_STATIC_AUTH_TYPES).default("none"),
  authHeader: z.string().trim().max(64).default(""),
  notes: z.string().trim().max(2000).default(""),
});

export const builderModelSchema = z.string().trim().max(200);

export const MCP_DOCS_AUTH_TYPES = ["none", "bearer", "basic", "header", "query", "cookie"] as const;
export const MAX_BUILDER_LINKS = 10;
export const MAX_CRAWL_DEPTH = 8;
export const MAX_BUILDER_FILES = 10;
export const MAX_BUILDER_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_BUILDER_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_BUILDER_REQUEST_BYTES = MAX_BUILDER_UPLOAD_BYTES + 4 * 1024 * 1024;
export const MCP_BUILDER_FILE_EXTENSIONS = [
  "pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg", "webp", "gif",
  "txt", "md", "markdown", "mdx", "rst", "adoc", "json", "jsonl", "yaml", "yml", "toml", "xml", "csv", "tsv",
  "html", "htm", "xhtml", "graphql", "proto", "raml", "wsdl", "har", "http",
] as const;

const DOCS_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const DOCS_QUERY_NAME = /^[A-Za-z0-9_.~[\]-]{1,64}$/;
const DOCS_HEADER_VALUE = /^[\x20-\x7e]*$/;
const RESERVED_DOCS_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "expect",
  "host",
  "http2-settings",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function hasUserInfo(value: string): boolean {
  const url = new URL(value);
  return Boolean(url.username || url.password);
}

export const builderLinkSchema = z
  .object({
    url: z.string().trim().max(2048),
    internal: z.boolean().default(false),
    crawl: z.boolean().default(true),
    auth: z.enum(MCP_DOCS_AUTH_TYPES).default("none"),
    name: z.string().trim().max(256).default(""),
    secret: z.string().max(4096).default(""),
  })
  .superRefine((link, ctx) => {
    const flag = (path: "url" | "name" | "secret", message: "required" | "invalid" | "insecure") =>
      ctx.addIssue({ code: "custom", path: [path], message });
    if (!link.url) flag("url", "required");
    else if (!/^https?:\/\/\S+$/i.test(link.url) || !URL.canParse(link.url) || hasUserInfo(link.url)) flag("url", "invalid");
    else if (/^http:/i.test(link.url) && !link.internal) flag("url", "insecure");
    if (link.auth === "none") return;
    if (link.auth === "basic") {
      if (!link.name) flag("name", "required");
      else if (link.name.includes(":") || hasControl(link.name)) flag("name", "invalid");
      if (hasControl(link.secret)) flag("secret", "invalid");
      return;
    }
    if (link.auth === "header") {
      if (!link.name) flag("name", "required");
      else if (!DOCS_HEADER_NAME.test(link.name) || RESERVED_DOCS_HEADERS.has(link.name.toLowerCase())) flag("name", "invalid");
    }
    if (link.auth === "query") {
      if (!link.name) flag("name", "required");
      else if (!DOCS_QUERY_NAME.test(link.name)) flag("name", "invalid");
    }
    if (!link.secret) flag("secret", "required");
    else if (link.auth === "query" ? hasControl(link.secret) : !DOCS_HEADER_VALUE.test(link.secret)) flag("secret", "invalid");
  });

export const builderDraftSchema = z.object({
  template: z.enum(MCP_BUILDER_TEMPLATES).default("custom"),
  instruction: z.string().trim().min(1).max(2_000),
  docs: z.string().trim().max(MAX_BUILDER_DOCS).default(""),
  links: z.array(builderLinkSchema).max(MAX_BUILDER_LINKS).default([]),
  address: z.string().trim().max(2048).default(""),
});

const mediaModel = z.string().trim().max(200).default("");

export const mediaServerSchema = z
  .object({
    name: z.string().trim().min(1).max(48),
    description: z.string().trim().max(500).default(""),
    imageModel: mediaModel,
    speechModel: mediaModel,
    speechVoice: z.string().trim().max(64).default(""),
    videoModel: mediaModel,
    transcriptionModel: mediaModel,
    enabled: z.boolean().default(true),
    defaultAccess: z.enum(MCP_ACCESS_LEVELS).default("none"),
  })
  .strict()
  .refine((input) => Boolean(input.imageModel || input.speechModel || input.videoModel || input.transcriptionModel));

export const MAX_KNOWLEDGE_SERVER_STORES = 50;
export const MAX_KNOWLEDGE_RESULTS = 20;
export const DEFAULT_KNOWLEDGE_RESULTS = 8;
export const MAX_KNOWLEDGE_QUERIES = 5;
export const MAX_KNOWLEDGE_READ_CHUNKS = 50;
export const MAX_KNOWLEDGE_LIST_DOCUMENTS = 100;

export const knowledgeServerSchema = z
  .object({
    name: z.string().trim().min(1).max(48),
    description: z.string().trim().max(500).default(""),
    allStores: z.boolean(),
    storeIds: z.array(z.string().trim().min(1).max(64)).max(MAX_KNOWLEDGE_SERVER_STORES).default([]),
    maxResults: z.number().int().min(1).max(MAX_KNOWLEDGE_RESULTS).default(DEFAULT_KNOWLEDGE_RESULTS),
    allowRead: z.boolean().default(true),
    enabled: z.boolean().default(true),
    defaultAccess: z.enum(MCP_ACCESS_LEVELS).default("none"),
  })
  .strict()
  .refine((input) => input.allStores || input.storeIds.length > 0, { path: ["storeIds"] });

const knowledgeQuery = z.string().trim().min(1).max(4096);
const knowledgeBaseIds = z.array(z.string().trim().min(1).max(64)).max(MAX_KNOWLEDGE_SERVER_STORES);
const chunkOffset = z.number().int().min(0).max(1_000_000);

export const searchKnowledgeArgsSchema = z
  .looseObject({
    query: knowledgeQuery.optional(),
    queries: z.array(knowledgeQuery).min(1).max(MAX_KNOWLEDGE_QUERIES).optional(),
    knowledge_base_ids: knowledgeBaseIds.optional(),
    max_results: z.number().int().min(1).max(MAX_KNOWLEDGE_RESULTS).optional(),
    filters: attributeFilterSchema.nullish(),
  })
  .refine((args) => Boolean(args.query || args.queries?.length), { message: "pass query or queries", path: ["query"] });

export const readDocumentArgsSchema = z.looseObject({
  knowledge_base_id: z.string().trim().min(1).max(64),
  document_id: z.string().trim().min(1).max(128),
  offset: chunkOffset.optional(),
  limit: z.number().int().min(1).max(MAX_KNOWLEDGE_READ_CHUNKS).optional(),
});

export const listDocumentsArgsSchema = z.looseObject({
  knowledge_base_id: z.string().trim().min(1).max(64),
  offset: chunkOffset.optional(),
  limit: z.number().int().min(1).max(MAX_KNOWLEDGE_LIST_DOCUMENTS).optional(),
});

export const hostedServerSchema = z
  .object({
    name: z.string().trim().min(1).max(48),
    description: z.string().trim().max(500),
    baseUrl: z.string().trim().min(1).max(2048).transform(normalizeBaseUrl),
    internal: z.boolean(),
    authType: z.enum(MCP_STATIC_AUTH_TYPES),
    authHeader: z.string().trim().max(64).default(""),
    secret: z
      .string()
      .max(4096)
      .default("")
      .refine((value) => ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127), {
        message: "invalid characters",
      }),
    tools: z.array(hostedToolSchema).min(1).max(MAX_HOSTED_TOOLS),
    template: z.boolean().default(false),
    credentialMode: z.enum(MCP_CREDENTIAL_MODES).default("shared"),
    credentialFallback: z.enum(MCP_CREDENTIAL_FALLBACKS).default("none"),
    defaultAccess: z.enum(MCP_ACCESS_LEVELS).default("none"),
    assignments: z
      .array(z.object({ scope: z.enum(MCP_SCOPES), id: z.string().min(1).max(64), ...accessRule }))
      .max(MAX_MCP_ASSIGNMENTS)
      .default([]),
  })
  .superRefine((value, ctx) => {
    const mode = value.credentialMode !== "shared" ? value.credentialMode : value.template ? "company" : "shared";
    const needsSharedSecret = mode === "shared" || (mode === "person" && value.credentialFallback === "shared");
    const allowEmptyBasic = value.authType === "basic" && !needsSharedSecret && !value.authHeader;
    if (!allowEmptyBasic && !authNameValid(value.authType, value.authHeader)) {
      ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid name" });
    }
    if (value.authType !== "none" && needsSharedSecret && !value.secret.trim()) {
      ctx.addIssue({ code: "custom", path: ["secret"], message: "secret required" });
    }
  });

const connectionShape = {
  url: z.string().trim().min(1).max(2048),
  authType: z.enum(MCP_AUTH_TYPES),
  authHeader: z.string().trim().max(64),
  secret: z
    .string()
    .max(4096)
    .refine((value) => ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127), {
      message: "invalid characters",
    }),
  internal: z.boolean(),
  oauthGrant: z.enum(MCP_OAUTH_GRANTS).default("authorization_code"),
  oauthClientId: z
    .string()
    .trim()
    .max(512)
    .regex(/^[\x21-\x7E]*$/)
    .default(""),
  oauthScopes: z
    .string()
    .trim()
    .max(1024)
    .regex(/^[\x21\x23-\x5B\x5D-\x7E ]*$/)
    .default(""),
};

function checkConnection(
  value: {
    authType: string;
    authHeader: string;
    oauthGrant: string;
    oauthClientId: string;
    credentialMode?: string;
    credentialFallback?: string;
  },
  ctx: z.RefinementCtx,
) {
  const mode = value.credentialMode ?? "shared";
  const fallback = value.credentialFallback ?? "none";
  const sharedBasic = mode === "shared" || (mode === "person" && fallback === "shared");
  const allowEmptyBasic = value.authType === "basic" && !sharedBasic && !value.authHeader;
  if (value.authType === "header") {
    if (!AUTH_HEADER_NAME.test(value.authHeader) || RESERVED_HEADERS.has(value.authHeader.toLowerCase())) {
      ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid header name" });
    }
  } else if (!allowEmptyBasic && !authNameValid(value.authType, value.authHeader)) {
    ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid name" });
  }
  if (value.authType === "oauth" && value.oauthGrant === "client_credentials" && !value.oauthClientId) {
    ctx.addIssue({ code: "custom", path: ["oauthClientId"], message: "client id required" });
  }
  if (mode === "person" && value.authType === "oauth" && value.oauthGrant === "client_credentials") {
    ctx.addIssue({ code: "custom", path: ["oauthGrant"], message: "client credentials not allowed for person mode" });
  }
}

export const mcpServerInputSchema = z
  .object({
    name: z.string().trim().min(1).max(48),
    description: z.string().trim().max(500),
    ...connectionShape,
    clearSecret: z.boolean(),
    enabled: z.boolean(),
    credentialMode: z.enum(MCP_CREDENTIAL_MODES).default("shared"),
    credentialFallback: z.enum(MCP_CREDENTIAL_FALLBACKS).default("none"),
    toolsRestricted: z.boolean(),
    allowedTools: toolNames,
  })
  .superRefine(checkConnection);

export const mcpProbeSchema = z
  .object({
    id: z.string().max(64).optional(),
    ...connectionShape,
  })
  .superRefine(checkConnection);

export const mcpAssignmentsSchema = z.object({
  serverId: z.string().min(1).max(64),
  orgId: z.string().min(1).max(64).optional(),
  defaultAccess: z.enum(MCP_ACCESS_LEVELS),
  assignments: z
    .array(z.object({ scope: z.enum(MCP_SCOPES), id: z.string().min(1).max(64), ...accessRule }))
    .max(MAX_MCP_ASSIGNMENTS),
});

export const mcpTargetsQuerySchema = z.object({ orgId: z.string().min(1).max(64).optional() });

export const mcpPermissionsSchema = z.object({
  serverId: z.string().min(1).max(64),
  toolActions: z
    .record(z.string().trim().min(1).max(128), z.enum(MCP_ACTIONS))
    .refine((value) => Object.keys(value).length <= 200, { message: "too many tools" }),
});

export const mcpInstallationSchema = z
  .object({
    serverId: z.string().min(1).max(64),
    orgId: z.string().min(1).max(64),
    enabled: z.boolean(),
    baseUrl: z.string().trim().max(2048).default("").transform(normalizeBaseUrl),
    authType: z.enum(MCP_AUTH_TYPES),
    authHeader: z.string().trim().max(64).default(""),
    secret: z
      .string()
      .max(4096)
      .default("")
      .refine((value) => ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127), {
        message: "invalid characters",
      }),
  })
  .superRefine((value, ctx) => {
    if (value.baseUrl && !/^https?:\/\//.test(value.baseUrl)) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "invalid url" });
    }
    if (value.authHeader && !authNameValid(value.authType, value.authHeader)) {
      ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid name" });
    }
  });

export const mcpTemplateSchema = z.object({
  id: z.string().min(1).max(64),
  template: z.boolean(),
});

export const mcpCredentialModeSchema = z.object({
  id: z.string().min(1).max(64),
  credentialMode: z.enum(MCP_CREDENTIAL_MODES),
  credentialFallback: z.enum(MCP_CREDENTIAL_FALLBACKS).default("none"),
});

const credentialDraftSchema = z
  .object({
    authType: z.enum(MCP_STATIC_AUTH_TYPES),
    authHeader: z.string().trim().max(64).default(""),
    secret: z
      .string()
      .max(4096)
      .default("")
      .refine((value) => !hasControl(value), { message: "invalid characters" }),
    baseUrl: z.string().trim().max(2048).default("").transform(normalizeBaseUrl),
  })
  .superRefine((value, ctx) => {
    if (value.baseUrl && !/^https?:\/\//.test(value.baseUrl)) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "invalid url" });
    }
    if (value.authHeader && !authNameValid(value.authType, value.authHeader)) {
      ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid name" });
    }
  });

export const mcpCredentialTestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("server"), serverId: z.string().min(1).max(64) }),
  z.object({
    kind: z.literal("installation"),
    serverId: z.string().min(1).max(64),
    orgId: z.string().min(1).max(64),
    draft: credentialDraftSchema.optional(),
  }),
  z.object({ kind: z.literal("personal"), serverId: z.string().min(1).max(64), draft: credentialDraftSchema.optional() }),
]);

export const mcpServerIdSchema = z.string().min(1).max(64);

export const mcpInstallationTargetSchema = z.object({
  serverId: z.string().min(1).max(64),
  orgId: z.string().min(1).max(64),
});

const personalCredentialShape = {
  serverId: z.string().min(1).max(64),
  instanceId: z.string().min(1).max(64).optional(),
  enabled: z.boolean().default(true),
  authType: z.enum(MCP_STATIC_AUTH_TYPES),
  authHeader: z.string().trim().max(64).default(""),
  secret: z
    .string()
    .max(4096)
    .default("")
    .refine((value) => !hasControl(value), { message: "invalid characters" }),
  clearSecret: z.boolean().default(false),
};

function checkPersonalCredential(value: { authType: string; authHeader: string }, ctx: z.RefinementCtx) {
  if (!value.authHeader) return;
  if (value.authType === "header") {
    if (!AUTH_HEADER_NAME.test(value.authHeader) || RESERVED_HEADERS.has(value.authHeader.toLowerCase())) {
      ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid header name" });
    }
  } else if (!authNameValid(value.authType, value.authHeader)) {
    ctx.addIssue({ code: "custom", path: ["authHeader"], message: "invalid name" });
  }
}

export const mcpPersonalCredentialSchema = z.object(personalCredentialShape).superRefine(checkPersonalCredential);

export const mcpMemberCredentialSchema = z
  .object({
    ...personalCredentialShape,
    memberId: z.string().min(1).max(64),
  })
  .superRefine(checkPersonalCredential);

export const mcpMemberCredentialTargetSchema = z.object({
  serverId: z.string().min(1).max(64),
  instanceId: z.string().min(1).max(64).optional(),
  memberId: z.string().min(1).max(64),
});

export const mcpPersonalTargetSchema = z.union([
  z
    .string()
    .min(1)
    .max(64)
    .transform((serverId) => ({ serverId, instanceId: undefined })),
  z.object({ serverId: z.string().min(1).max(64), instanceId: z.string().min(1).max(64).optional() }),
]);

export const mcpOAuthCallbackSchema = z.object({
  code: z.string().max(4096).default(""),
  state: z.string().max(512).default(""),
  iss: z.string().max(2048).nullable().default(null),
  error: z.string().max(256).default(""),
});

const MAX_KEY_MCP_SERVERS = 200;

export const keyMcpServerIdsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(MAX_KEY_MCP_SERVERS)
  .transform((ids) => [...new Set(ids)]);

export const mcpTokenTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("self") }),
  z.object({ kind: z.literal("member"), id: z.string().min(1).max(64) }),
  z.object({ kind: z.literal("project"), id: z.string().min(1).max(64) }),
]);

const MAX_TOKEN_DAYS = 3650;

export const mcpTokenCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  target: mcpTokenTargetSchema,
  servers: z
    .array(z.object({ serverId: z.string().min(1).max(64), access: z.enum(MCP_RULE_ACCESS).exclude(["none"]) }))
    .max(MAX_KEY_MCP_SERVERS),
  knowledgeStoreIds: z.array(z.string().trim().min(1).max(64)).max(MAX_KNOWLEDGE_SERVER_STORES).default([]),
  systemPermissions: z.array(z.string().trim().min(1).max(40)).max(40).default([]),
  days: z.number().int().min(0).max(MAX_TOKEN_DAYS).default(0),
  allowedIps: z.array(z.string().trim().min(1).max(64)).max(100).default([]),
});

export const keyMcpAccessSchema = z.object({
  keyId: z.string().min(1).max(64),
  serverIds: keyMcpServerIdsSchema.optional(),
  servers: z
    .array(z.object({ serverId: z.string().min(1).max(64), ...accessRule }))
    .max(500),
});
