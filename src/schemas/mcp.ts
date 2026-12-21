import { z } from "zod";
import { normalizeBaseUrl } from "@/lib/mcp/base-url";
import { attributeFilterSchema } from "@/schemas/rag";
import type { McpRuleScope } from "@/types/mcp";

export const BUILDER_MODEL_KEY = "mcp_builder_model";
export const BUILDER_JEV_MODEL_KEY = "mcp_builder_jev_model";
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

export function installedAuthName(authType: string, name: string, server: { authType: string; authHeader: string }): string {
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

export const MAX_AUTH_HEADERS = 4;

export function authHeaderNames(value: string): string[] {
  return value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

export function credentialHeaderNamesValid(value: string): boolean {
  const names = authHeaderNames(value);
  const distinct = new Set(names.map((name) => name.toLowerCase()));
  return (
    names.length > 0 &&
    names.length <= MAX_AUTH_HEADERS &&
    distinct.size === names.length &&
    names.every((name) => AUTH_HEADER_NAME.test(name) && !RESERVED_HEADERS.has(name.toLowerCase()))
  );
}

export function authNameValid(authType: string, value: string): boolean {
  const name = value.trim();
  if (authType === "header") return credentialHeaderNamesValid(name);
  if (authType === "basic") return name.length > 0 && name.length <= 64 && !name.includes(":") && !hasControl(name);
  if (authType === "query") return AUTH_QUERY_NAME.test(name);
  return true;
}

export const HOSTED_PARAM_LOCATIONS = ["path", "query", "header", "cookie"] as const;
export const HOSTED_QUERY_STYLES = ["form", "spaceDelimited", "pipeDelimited", "deepObject", "json"] as const;
export const HOSTED_BODY_ENCODINGS = ["json", "form", "multipart", "xml", "text", "binary"] as const;
export const HOSTED_RESPONSE_KINDS = ["json", "text", "binary"] as const;
export const HOSTED_PAGINATION_KINDS = ["link", "cursor", "page", "offset"] as const;
export const HOSTED_VERIFICATION_STATUSES = ["passed", "failed", "untested"] as const;
export const MAX_HOSTED_PARAMS = 100;
export const MAX_HOSTED_EXAMPLES = 3;

const HOSTED_ARG_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const HOSTED_WIRE_NAME = /^[A-Za-z0-9_.\-[\]$@:]{1,128}$/;
const HOSTED_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const HOSTED_MEDIA_TYPE = /^[A-Za-z0-9!#$&^_.+-]{1,64}\/[A-Za-z0-9!#$&^_.+*-]{1,64}(?:\s*;\s*[A-Za-z0-9_-]{1,32}=[A-Za-z0-9_.+-]{1,64})*$/;
const JSON_POINTER = /^(?:\/[^/]{0,128}){0,16}$/;

export const HOSTED_ARG_HEADER_BLOCKLIST = new Set([...RESERVED_HEADERS, "authorization", "proxy-authorization"]);

function plainHeaderValue(value: string): boolean {
  return ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

function staticHeaderAllowed(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "accept" || !HOSTED_ARG_HEADER_BLOCKLIST.has(lower);
}

const hostedHeaders = z
  .record(z.string().regex(HOSTED_HEADER_NAME), z.string().max(1000).refine(plainHeaderValue, { message: "invalid characters" }))
  .refine((headers) => Object.keys(headers).length <= 20 && Object.keys(headers).every(staticHeaderAllowed), {
    message: "header not allowed",
  });

export const hostedParamSchema = z.object({
  arg: z.string().trim().regex(HOSTED_ARG_NAME),
  name: z.string().trim().regex(HOSTED_WIRE_NAME),
  in: z.enum(HOSTED_PARAM_LOCATIONS),
  style: z.enum(HOSTED_QUERY_STYLES).optional(),
  explode: z.boolean().optional(),
});

export const hostedBodySchema = z.object({
  encoding: z.enum(HOSTED_BODY_ENCODINGS),
  contentType: z.string().trim().regex(HOSTED_MEDIA_TYPE).optional(),
  root: z.string().trim().regex(HOSTED_ARG_NAME).optional(),
  into: z.string().trim().regex(HOSTED_WIRE_NAME).optional(),
  fixed: z.record(z.string(), z.unknown()).optional(),
  fields: z.record(z.string().regex(HOSTED_ARG_NAME), z.string().regex(HOSTED_WIRE_NAME)).optional(),
  files: z.array(z.string().regex(HOSTED_ARG_NAME)).max(20).optional(),
});

export const hostedResponseSchema = z.object({
  kind: z.enum(HOSTED_RESPONSE_KINDS).optional(),
  accept: z.string().trim().max(200).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  items: z.string().regex(JSON_POINTER).optional(),
  pagination: z
    .object({
      kind: z.enum(HOSTED_PAGINATION_KINDS),
      param: z.string().regex(HOSTED_ARG_NAME).optional(),
      next: z.string().regex(JSON_POINTER).optional(),
    })
    .optional(),
  headers: z.array(z.string().regex(HOSTED_HEADER_NAME)).max(10).optional(),
});

export const hostedVerificationSchema = z.object({
  status: z.enum(HOSTED_VERIFICATION_STATUSES),
  at: z.string().max(40),
  httpStatus: z.number().int().min(100).max(599).optional(),
  code: z.string().max(64).optional(),
});

export const hostedToolSchema = z
  .object({
    name: z
      .string()
      .trim()
      .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
    title: z.string().trim().max(200).default(""),
    description: z.string().trim().max(2000).default(""),
    action: z.enum(MCP_ACTIONS),
    method: z.enum(MCP_HTTP_METHODS),
    path: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^\/(?!\/)(?!.*\.\.)[A-Za-z0-9._~{}:/[\]()',=@$-]*$/),
    query: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_.-]{1,64}$/),
      )
      .max(50)
      .default([]),
    inputSchema: z.record(z.string(), z.unknown()).default({}),
    params: z.array(hostedParamSchema).max(MAX_HOSTED_PARAMS).optional(),
    headers: hostedHeaders.optional(),
    body: hostedBodySchema.optional(),
    response: hostedResponseSchema.optional(),
    examples: z.array(z.record(z.string(), z.unknown())).max(MAX_HOSTED_EXAMPLES).optional(),
    verification: hostedVerificationSchema.optional(),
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
    hostedWiringIssues(tool, properties).forEach((issue) => ctx.addIssue({ code: "custom", path: issue.path, message: issue.message }));
  });

type HostedWiringIssue = { path: (string | number)[]; message: string };

function hostedWiringIssues(
  tool: { path: string; params?: z.infer<typeof hostedParamSchema>[]; body?: z.infer<typeof hostedBodySchema> },
  properties: Record<string, unknown>,
): HostedWiringIssue[] {
  const issues: HostedWiringIssue[] = [];
  const placeholders = new Set([...tool.path.matchAll(PATH_PARAM)].map((match) => match[1]!));
  const wires = new Set<string>();
  const args = new Set<string>();
  (tool.params ?? []).forEach((param, index) => {
    if (!(param.arg in properties)) issues.push({ path: ["params", index, "arg"], message: "unknown argument" });
    if (args.has(param.arg)) issues.push({ path: ["params", index, "arg"], message: "argument mapped twice" });
    args.add(param.arg);
    const wire = `${param.in}\u0000${param.in === "header" ? param.name.toLowerCase() : param.name}`;
    if (wires.has(wire)) issues.push({ path: ["params", index, "name"], message: "duplicate parameter" });
    wires.add(wire);
    if (param.in === "path" && !placeholders.has(param.arg))
      issues.push({ path: ["params", index, "arg"], message: "path parameter not in path" });
    if (param.in === "header" && HOSTED_ARG_HEADER_BLOCKLIST.has(param.name.toLowerCase())) {
      issues.push({ path: ["params", index, "name"], message: "header not allowed" });
    }
    if (param.style && param.style !== "form" && param.in !== "query")
      issues.push({ path: ["params", index, "style"], message: "style needs a query parameter" });
  });
  const body = tool.body;
  if (!body) return issues;
  const inBody = (arg: string, path: (string | number)[]) => {
    if (!(arg in properties)) issues.push({ path, message: "unknown argument" });
    if (args.has(arg) || placeholders.has(arg)) issues.push({ path, message: "argument already used outside the body" });
  };
  if (body.root) inBody(body.root, ["body", "root"]);
  (body.files ?? []).forEach((arg, index) => inBody(arg, ["body", "files", index]));
  Object.keys(body.fields ?? {}).forEach((arg) => inBody(arg, ["body", "fields", arg]));
  if (body.files?.length && body.encoding !== "multipart") issues.push({ path: ["body", "files"], message: "files need multipart encoding" });
  if (body.encoding === "binary" && !body.root) issues.push({ path: ["body", "root"], message: "binary body needs a root argument" });
  return issues;
}

const HOSTED_SESSION_PATH = /^\/(?!\/)(?!.*\.\.)[A-Za-z0-9._~:/[\]-]*$/;

export const hostedSessionSchema = z
  .object({
    method: z.enum(["POST", "GET"]),
    path: z.string().trim().min(1).max(512).regex(HOSTED_SESSION_PATH),
    encoding: z.enum(["json", "form"]),
    fields: z
      .record(z.string().regex(HOSTED_WIRE_NAME), z.string().max(512).refine(plainHeaderValue, { message: "invalid characters" }))
      .refine((fields) => Object.keys(fields).length <= 20, { message: "too many fields" }),
    tokens: z
      .record(
        z.string().regex(HOSTED_ARG_NAME),
        z.object({ from: z.enum(["body", "header", "cookie"]), name: z.string().trim().min(1).max(256) }),
      )
      .refine((tokens) => Object.keys(tokens).length >= 1 && Object.keys(tokens).length <= 10, { message: "one to ten tokens" }),
    apply: z
      .array(
        z.object({
          in: z.enum(["header", "cookie", "query"]),
          name: z.string().trim().regex(HOSTED_WIRE_NAME),
          prefix: z.string().max(64).refine(plainHeaderValue, { message: "invalid characters" }).optional(),
          source: z.string().regex(HOSTED_ARG_NAME),
        }),
      )
      .min(1)
      .max(10),
    ttlSeconds: z.number().int().min(60).max(86_400).optional(),
  })
  .superRefine((session, ctx) => {
    for (const [key, token] of Object.entries(session.tokens)) {
      const valid = token.from === "body" ? JSON_POINTER.test(token.name) : HOSTED_HEADER_NAME.test(token.name);
      if (!valid) ctx.addIssue({ code: "custom", path: ["tokens", key, "name"], message: "invalid token name" });
    }
    session.apply.forEach((entry, index) => {
      if (!(entry.source in session.tokens)) ctx.addIssue({ code: "custom", path: ["apply", index, "source"], message: "unknown token" });
      if (entry.in !== "query" && !HOSTED_HEADER_NAME.test(entry.name)) {
        ctx.addIssue({ code: "custom", path: ["apply", index, "name"], message: "invalid name" });
      }
      const lower = entry.name.toLowerCase();
      if (entry.in === "header" && lower !== "authorization" && HOSTED_ARG_HEADER_BLOCKLIST.has(lower)) {
        ctx.addIssue({ code: "custom", path: ["apply", index, "name"], message: "header not allowed" });
      }
    });
  });

export const hostedSpecFieldsSchema = z.object({
  headers: hostedHeaders.optional(),
  session: hostedSessionSchema.optional(),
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
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "txt",
  "md",
  "markdown",
  "mdx",
  "rst",
  "adoc",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "csv",
  "tsv",
  "html",
  "htm",
  "xhtml",
  "graphql",
  "proto",
  "raml",
  "wsdl",
  "har",
  "http",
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
    headers: hostedSpecFieldsSchema.shape.headers,
    session: hostedSpecFieldsSchema.shape.session,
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
    if (value.session && value.authType !== "basic") {
      ctx.addIssue({ code: "custom", path: ["session"], message: "session login needs basic credentials" });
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
    if (!credentialHeaderNamesValid(value.authHeader)) {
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
  assignments: z.array(z.object({ scope: z.enum(MCP_SCOPES), id: z.string().min(1).max(64), ...accessRule })).max(MAX_MCP_ASSIGNMENTS),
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
    if (!credentialHeaderNamesValid(value.authHeader)) {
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
  servers: z.array(z.object({ serverId: z.string().min(1).max(64), ...accessRule })).max(500),
});
