import type { McpCoverage } from "@/types/mcp-build";
import type { AssignmentSource } from "@/types/providers";
import type { JsonMap, Principal } from "@/types/gateway";
import type { OutputGuard } from "@/types/guardrails";
import type { VectorScope } from "@/types/rag";
import type { KeyKind } from "@/types/keys";
import type { Permission } from "@/types/auth";

export type McpStaticAuthType = "none" | "bearer" | "basic" | "header" | "query";

export type McpAuthType = McpStaticAuthType | "oauth";

export type McpOAuthGrant = "authorization_code" | "client_credentials";

export type McpCredentialMode = "shared" | "company" | "person";

export type McpRuleScope = "org" | "team" | "project" | "member" | "user" | "key";

export type McpCredentialFallback = "none" | "company" | "shared";

export type McpTransport = "streamable_http" | "sse";

export type McpEra = "modern" | "legacy" | "sse";

export type McpAccessLevel = "none" | "read" | "write" | "all";

export type McpRuleAccess = McpAccessLevel | "inherit";

export type McpServerStatus = "connected" | "error" | "disabled" | "unchecked" | "signin";

export type McpChallenge = {
  resourceMetadata: string;
  scope: string;
  error: string;
};

export type McpAuth = {
  headers(signal?: AbortSignal): Promise<Record<string, string>>;
  rejected(challenge: McpChallenge | null, signal?: AbortSignal): Promise<boolean>;
  insufficientScope?(scope: string): Promise<void>;
};

export type McpConnection = {
  transport: McpTransport;
  protocolVersion: string;
};

export type McpHeaderParam = {
  path: string[];
  header: string;
};

export type McpToolAction = "read" | "write" | "delete";

export type McpServerKind = "remote" | "hosted" | "media" | "knowledge";

export type McpMediaKind = "image" | "speech" | "video" | "transcription";

export type McpMediaSpec = {
  image: { model: string };
  speech: { model: string; voice: string };
  video: { model: string };
  transcription: { model: string };
};

export type McpKnowledgeSpec = {
  storeIds: string[] | "all";
  maxResults: number;
  allowRead: boolean;
};

export type McpKnowledgeView = {
  allStores: boolean;
  storeIds: string[];
  maxResults: number;
  allowRead: boolean;
};

export type McpKnowledgeStoreChoice = {
  id: string;
  name: string;
  orgName: string;
  scope: VectorScope;
};

export type McpToolSpec = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonMap;
  action?: McpToolAction;
  hint?: McpToolAction;
  outputSchema?: JsonMap;
  icons?: JsonMap[];
  annotations?: JsonMap;
};

export type McpToolActions = Record<string, McpToolAction>;

export type HostedParamLocation = "path" | "query" | "header" | "cookie";

export type HostedQueryStyle = "form" | "spaceDelimited" | "pipeDelimited" | "deepObject" | "json";

export type HostedParam = {
  arg: string;
  name: string;
  in: HostedParamLocation;
  style?: HostedQueryStyle;
  explode?: boolean;
};

export type HostedBodyEncoding = "json" | "form" | "multipart" | "xml" | "text" | "binary";

export type HostedBody = {
  encoding: HostedBodyEncoding;
  contentType?: string;
  root?: string;
  into?: string;
  fixed?: JsonMap;
  fields?: Record<string, string>;
  files?: string[];
};

export type HostedResponseKind = "json" | "text" | "binary";

export type HostedPaginationKind = "link" | "cursor" | "page" | "offset";

export type HostedPagination = {
  kind: HostedPaginationKind;
  param?: string;
  next?: string;
};

export type HostedResponse = {
  kind?: HostedResponseKind;
  accept?: string;
  outputSchema?: JsonMap;
  items?: string;
  pagination?: HostedPagination;
  headers?: string[];
};

export type HostedVerificationStatus = "passed" | "failed" | "untested";

export type HostedVerification = {
  status: HostedVerificationStatus;
  at: string;
  httpStatus?: number;
  code?: string;
};

export type HostedTool = {
  name: string;
  title: string;
  description: string;
  action: McpToolAction;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query: string[];
  inputSchema: JsonMap;
  params?: HostedParam[];
  headers?: Record<string, string>;
  body?: HostedBody;
  response?: HostedResponse;
  examples?: JsonMap[];
  verification?: HostedVerification;
};

export type HostedSessionTokenSource = {
  from: "body" | "header" | "cookie";
  name: string;
};

export type HostedSessionApply = {
  in: "header" | "cookie" | "query";
  name: string;
  prefix?: string;
  source: string;
};

export type HostedSessionLogin = {
  method: "POST" | "GET";
  path: string;
  encoding: "json" | "form";
  fields: Record<string, string>;
  tokens: Record<string, HostedSessionTokenSource>;
  apply: HostedSessionApply[];
  ttlSeconds?: number;
};

export type HostedSpec = {
  tools: HostedTool[];
  headers?: Record<string, string>;
  session?: HostedSessionLogin;
};

export type McpBuilderTemplate = "readonly" | "writes" | "full" | "custom";

export type McpDraftServer = {
  name: string;
  description: string;
  baseUrl: string;
  internal: boolean;
  authType: McpStaticAuthType;
  authHeader: string;
  notes: string;
};

export type McpDraftReading = {
  server: McpDraftServer | null;
  tools: HostedTool[];
  cut: boolean;
};

export type McpOpenApiImport = {
  server: McpDraftServer;
  tools: HostedTool[];
  operations: number;
  spec?: Partial<Pick<HostedSpec, "headers" | "session">>;
};

export type McpDocsAuthType = "none" | "bearer" | "basic" | "header" | "query" | "cookie";

export type McpDocsAuth = {
  type: McpDocsAuthType;
  name: string;
  secret: string;
};

export type McpDocsLink = {
  url: string;
  internal: boolean;
  crawl: boolean;
  auth: McpDocsAuthType;
  name: string;
  secret: string;
};

export type McpDocsCookie = {
  name: string;
  value: string;
  path: string;
  secure: boolean;
};

export type McpDocsJar = Map<string, McpDocsCookie>;

export type McpDocsSession = {
  start: URL;
  fetchImpl: McpFetch;
  auth: McpDocsAuth;
  jar: McpDocsJar;
  signal?: AbortSignal;
};

export type McpDocsResponse = {
  url: URL;
  requested: URL;
  redirected: boolean;
  contentType: string;
  bytes: Uint8Array;
};

export type McpDocsPage = {
  url: string;
  title: string;
  text: string;
};

export type McpCrawlLimit = "depth" | "pages" | "bytes" | "time";

export type McpCrawlStats = {
  pages: number;
  skipped: number;
  failed: number;
  truncated: McpCrawlLimit | null;
};

export type McpCrawlBudget = {
  pages: number;
  bytes: number;
  fetches: number;
  deadline: number;
};

export type McpCrawlSummary = McpCrawlStats & {
  link: number;
  url: string;
};

export type McpDocsSpec = {
  url: string;
  text: string;
};

export type McpDocsSite = {
  link: number;
  session: McpDocsSession;
  scopes: string[];
  pages: McpDocsPage[];
  specs: McpDocsSpec[];
  stats: McpCrawlStats;
  budget: McpCrawlBudget;
  seen: Set<string>;
  texts: Set<string>;
};

export type McpDocsCrawl = {
  first: McpDocsResponse;
  site: McpDocsSite | null;
};

export type McpDocsFetched = { page: McpDocsPage } | { error: string };

export type McpDocsLinkRow = McpDocsLink & { key: string };

export type McpDocsFileRow = { key: string; file: File };

export type McpLinkedDocument = {
  url: string;
  contentType: string;
  bytes: Uint8Array;
};

export type McpBuilderUpload = {
  name: string;
  type: string;
  bytes: Uint8Array;
};

export type McpDocsSourceKind = "link" | "text" | "file";

export type McpDocsSourceRef = {
  kind: McpDocsSourceKind;
  name: string;
};

export type McpDocsSource =
  | { ref: McpDocsSourceRef; text: string; link: string; pages: McpDocsPage[] }
  | { ref: McpDocsSourceRef; part: JsonMap };

export type McpBuilderSection = {
  label: string;
  pages: McpDocsPage[];
};

export type McpBuilderLibrary = {
  sections: McpBuilderSection[];
  attachments: JsonMap[];
  fetchPage: ((url: string) => Promise<McpDocsFetched>) | null;
};

export type McpBuilderTurn = {
  message: JsonMap;
  text: string;
  cut: boolean;
  calls: McpToolCall[];
  toolsAccepted: boolean;
  usage?: { inputTokens: number; outputTokens: number };
};

export type McpBuilderCallOptions = { responseFormat?: JsonMap };

export type McpBuilderComplete = (messages: JsonMap[], tools: JsonMap[] | null, options?: McpBuilderCallOptions) => Promise<McpBuilderTurn>;

export type McpBuilderResult = {
  server: McpDraftServer;
  tools: HostedTool[];
  passes: number;
  parts: number;
};

export type McpDocsLogin = {
  link: number;
  authType: Exclude<McpStaticAuthType, "none">;
  authHeader: string;
  secret: string;
};

export type McpApiAddress = { given?: string; hinted?: string };

export type McpDraft = McpDraftServer & {
  tools: HostedTool[];
  included: string[];
  source: "openapi" | "model";
  operations: number;
  importedFrom: McpDocsSourceRef | null;
  unused: McpDocsSourceRef[];
  crawls: McpCrawlSummary[];
  passes: number;
  parts: number;
  coverage: McpCoverage | null;
};

export type McpMediaModel = {
  alias: string;
  label: string;
  kinds: McpMediaKind[];
};

export type McpBuilderModel = {
  alias: string;
  label: string;
  internal: boolean;
};

export type McpServerRecord = {
  id: string;
  name: string;
  url: string;
  authType: McpAuthType;
  authHeader: string;
  authSecret: string;
  internal: boolean;
  oauthGrant: McpOAuthGrant;
  oauthClientId: string;
  oauthScopes: string;
  transport: McpTransport;
  protocolVersion: string;
  kind: McpServerKind;
  spec: HostedSpec;
  media: McpMediaSpec;
  knowledge: McpKnowledgeSpec;
  installationId?: string;
  credentialId?: string;
  instanceId?: string;
};

export type McpAccessGrant = {
  access: McpRuleAccess;
  extraTools: string[];
  blockedTools: string[];
};

export type McpInstallationView = {
  id: string;
  orgId: string;
  orgLabel: string;
  enabled: boolean;
  baseUrl: string;
  authType: McpAuthType;
  authHeader: string;
  hasSecret: boolean;
  oauth: McpOAuthView | null;
};

export type McpCredentialCheck = {
  lastError: string;
  checkedAt: string | null;
};

export type McpInstallationStatusView = McpInstallationView & McpCredentialCheck;

export type McpInstanceScope = "platform" | "company";

export type McpInstanceView = McpCredentialCheck & {
  id: string;
  serverId: string;
  scope: McpInstanceScope;
  orgId: string | null;
  orgLabel: string;
  name: string;
  slug: string;
  description: string;
  enabled: boolean;
  baseUrl: string;
  authType: McpAuthType;
  authHeader: string;
  hasSecret: boolean;
  oauth: McpOAuthView | null;
  canEdit: boolean;
  myCredential: McpPersonalCredentialView | null;
  createdAt: string;
  updatedAt: string;
};

export type McpInstanceCount = {
  total: number;
  enabled: number;
  failing: number;
};

export type McpInstanceInput = {
  serverId: string;
  orgId: string | null;
  name: string;
  slug?: string;
  description: string;
  enabled: boolean;
  baseUrl: string;
  authType: McpAuthType;
  authHeader: string;
  secret: string;
  clearSecret: boolean;
};

export type McpInstanceUpdate = Omit<McpInstanceInput, "orgId"> & { instanceId: string };

export type McpInstanceTarget = { serverId: string; instanceId: string };

export type McpInstanceDraft = {
  authType: McpStaticAuthType;
  authHeader: string;
  secret: string;
  baseUrl: string;
};

export type McpInstanceTestInput = {
  serverId: string;
  instanceId?: string;
  orgId?: string | null;
  draft?: McpInstanceDraft;
};

export type McpInstanceList = {
  serverId: string;
  instances: McpInstanceView[];
  canManagePlatform: boolean;
  companyIds: string[] | "all";
};

export type McpInstanceCredentialSource = "server" | "instance" | "personal";

export type McpInstanceRef = {
  id: string | null;
  slug: string;
  name: string;
  scope: "default" | McpInstanceScope;
  orgId: string | null;
};

export type McpInstanceConnection = McpInstanceRef & {
  credential: McpInstanceCredentialSource;
  record: McpServerRecord;
};

export type McpInstanceTestResult = McpProbeResult & {
  instanceId: string | null;
  checkedAt: string;
};

export type McpInstanceSaved = {
  instance: McpInstanceView;
  test: McpInstanceTestResult | null;
};

export type McpPersonalCredentialView = {
  id: string;
  authType: McpAuthType;
  authHeader: string;
  hasSecret: boolean;
  enabled: boolean;
  oauth: McpOAuthView | null;
} & McpCredentialCheck;

export type McpAssignmentRule = {
  serverId: string;
  orgId: string | null;
  teamId: string | null;
  projectId: string | null;
  memberId: string | null;
  keyId: string | null;
  userId?: string | null;
} & McpAccessGrant;

export type McpChain = {
  orgId: string;
  teamId: string;
  projectId: string;
  memberId: string;
  keyId: string;
  userId?: string;
  serverIds?: readonly string[];
  keyNarrowsOnly?: boolean;
};

export type McpServerPolicy = {
  id: string;
  name: string;
  defaultAccess: McpAccessLevel;
  enabled: boolean;
  toolsRestricted: boolean;
  allowedTools: string[];
  tools: McpToolSpec[];
};

export type McpEffectiveServer = {
  serverId: string;
  serverName: string;
  tools: McpToolSpec[];
  level?: McpAccessLevel;
  pinned?: string[];
};

export type McpBoundTool = {
  name: string;
  serverId: string;
  serverName: string;
  tool: McpToolSpec;
  instanceArg?: string;
};

export type McpHostedLogin = {
  username: string;
  password: string;
  key: string;
};

export type McpHostedAuth = {
  headers: Record<string, string>;
  query: Record<string, string>;
  login?: McpHostedLogin;
};

export type HostedFilePart = {
  filename: string;
  contentType: string;
  data: Uint8Array;
};

export type HostedFileStore = {
  read(id: string): Promise<HostedFilePart | null>;
  store(file: HostedFilePart): Promise<JsonMap>;
};

export type HostedCallContext = {
  files?: HostedFileStore;
};

export type HostedRequestPreview = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
};

export type McpToolOutcome = {
  text: string;
  isError: boolean;
  structured?: JsonMap;
  item?: JsonMap;
  content?: JsonMap[];
  cause?: unknown;
};

export type McpToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export type McpExecutor = {
  call(bound: McpBoundTool, args: JsonMap, signal: AbortSignal, hooks?: McpRpcHooks): Promise<McpToolOutcome>;
  timeoutMs(bound: McpBoundTool): number;
  close(): Promise<void>;
};

export type McpToolset = {
  tools: McpBoundTool[];
  byName: Map<string, McpBoundTool>;
  executor: McpExecutor;
};

export type McpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; bytes?: Uint8Array; signal: AbortSignal },
) => Promise<Response>;

export type McpSseEvent = {
  event: string;
  data: string;
  id: string | null;
  retry: number | null;
};

export type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

export type McpServerView = {
  id: string;
  name: string;
  description: string;
  url: string;
  authType: McpAuthType;
  authHeader: string;
  hasSecret: boolean;
  oauthGrant: McpOAuthGrant;
  oauthClientId: string;
  oauthScopes: string;
  oauth: McpOAuthView | null;
  internal: boolean;
  kind: McpServerKind;
  media: McpMediaSpec | null;
  knowledge: McpKnowledgeView | null;
  enabled: boolean;
  global: boolean;
  defaultAccess: McpAccessLevel;
  template: boolean;
  credentialMode: McpCredentialMode;
  credentialFallback: McpCredentialFallback;
  myCredential: McpPersonalCredentialView | null;
  personalConnectionCount: number;
  toolsRestricted: boolean;
  allowedTools: string[];
  tools: McpToolSpec[];
  toolActions: McpToolActions;
  toolVerification?: Record<string, HostedVerification>;
  installations: McpInstallationStatusView[];
  instanceCount: McpInstanceCount;
  transport: McpTransport;
  protocolVersion: string;
  era: McpEra | null;
  refreshedAt: string | null;
  lastError: string;
  status: McpServerStatus;
  assignments: McpAssignmentView[];
  updatedAt: string;
};

export type McpOAuthView = {
  status: "active" | "expired";
  scope: string;
  needsScope: string;
  expiresAt: string | null;
  connectedAt: string;
};

export type McpAssignmentView = {
  scope: McpRuleScope;
  id: string;
  label: string;
} & McpAccessGrant;

export type McpAssignmentInput = {
  scope: McpRuleScope;
  id: string;
} & McpAccessGrant;

export type McpTargetOption = {
  id: string;
  label: string;
  detail: string;
  orgId: string;
  teamId: string;
  projectId: string;
  memberId: string;
  userId: string;
  serverIds: string[];
  narrowsOnly: boolean;
};

export type McpTargetOptions = Record<McpRuleScope, McpTargetOption[]>;

export type McpServerInput = {
  name: string;
  description: string;
  url: string;
  authType: McpAuthType;
  authHeader: string;
  secret: string;
  clearSecret: boolean;
  oauthGrant: McpOAuthGrant;
  oauthClientId: string;
  oauthScopes: string;
  internal: boolean;
  enabled: boolean;
  credentialMode: McpCredentialMode;
  credentialFallback: McpCredentialFallback;
  toolsRestricted: boolean;
  allowedTools: string[];
};

export type McpProbeResult = {
  connected: boolean;
  tools: McpToolSpec[];
  serverName: string;
  error: string;
  transport: McpTransport | null;
  protocolVersion: string;
  era: McpEra | null;
};

export type McpAccessSource = { kind: "default" } | { kind: "rule"; rule: McpAssignmentView };

export type McpCeiling = {
  level: McpAccessLevel | null;
  limitedBy: McpAccessSource | null;
  allows: (tool: Pick<McpToolSpec, "name">) => boolean;
};

export type McpExplanation = {
  state: "granted" | "blocked" | "none";
  level: McpAccessLevel;
  limitedBy: McpAccessSource | null;
  steps: McpAssignmentView[];
  usesDefault: boolean;
  tools: string[];
};

export type McpLoopLimits = {
  maxSteps: number;
  deadline: number;
};

export type McpUrlVerdict =
  | { ok: true; url: URL }
  | { ok: false; code: "MCP_URL_INVALID" | "MCP_URL_INSECURE" | "MCP_URL_BLOCKED" };

export type McpLoopContext = {
  principal: Principal;
  model: string;
  aliases: string[];
  outputGuard: OutputGuard | null;
  toolset: McpToolset;
  maxCost: number | null;
  signal?: AbortSignal;
  hubInstruction?: boolean;
};

export type McpCallRecord = {
  call: McpToolCall;
  bound: McpBoundTool;
  outcome: McpToolOutcome;
  content: string;
};

export type McpChatStep = {
  message: JsonMap;
  calls: McpCallRecord[];
};

export type McpChatRun = {
  final: JsonMap;
  transcript: JsonMap[];
  steps: McpChatStep[];
};

export type McpStreamEnd = { toolLimit: boolean };

export type McpStreamSink = {
  start(): string[];
  chunk(chunk: JsonMap): string[];
  toolStart(call: McpToolCall, bound: McpBoundTool): { index: number; events: string[] };
  toolEnd(index: number, record: McpCallRecord): string[];
  finish(end?: McpStreamEnd): string[];
  fail(message: string, code?: string, cause?: unknown): string[];
  done(transcript: JsonMap[]): Promise<void>;
};

export type McpStreamSlot = {
  id: string;
  name: string;
  arguments: string;
  kind: "pending" | "mcp" | "caller";
  out: number;
  held: JsonMap[];
};

export type McpMessagesBlock = {
  block: JsonMap;
  mcp: boolean;
  out: number;
  json: string;
};

export type McpAssignmentSource = AssignmentSource & {
  userId?: string | null;
  user?: { username: string; email: string; orgId: string | null } | null;
  access: string;
  extraTools: unknown;
  blockedTools: unknown;
};

export type McpTokenAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

export type McpOAuthClient = {
  clientId: string;
  clientSecret: string;
  authMethod: McpTokenAuthMethod;
  registration: "manual" | "metadata" | "dynamic";
  redirectUri: string;
};

export type McpResourceMetadata = {
  resource: string;
  authorizationServers: string[];
  scopesSupported: string[];
};

export type McpAuthServer = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
  revocationEndpoint: string;
  scopesSupported: string[];
  codeChallengeMethods: string[];
  tokenAuthMethods: string[];
  clientMetadataDocuments: boolean;
  issParameter: boolean;
};

export type McpOAuthDiscovery = {
  resource: string;
  scope: string;
  server: McpAuthServer;
};

export type McpTokenGrant = {
  access: string;
  refresh: string;
  scope: string;
  expiresAt: Date | null;
};

export type McpOAuthPending = {
  serverId: string;
  installationId: string;
  credentialId?: string;
  userId: string;
  url: string;
  state: string;
  verifier: string;
  issuer: string;
  issParameter: boolean;
  tokenEndpoint: string;
  revocationEndpoint: string;
  resource: string;
  scope: string;
  client: McpOAuthClient;
  issuedAt: number;
};

export type McpOAuthLoginState = {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  resource: string;
  client: McpOAuthClient;
  tokens: { access: string; refresh: string };
  scope: string;
  expiresAt: number | null;
  version: number;
};

export type McpKeyServerAccess = {
  serverId: string;
  name: string;
  description: string;
  kind: McpServerKind;
  enabled: boolean;
  template: boolean;
  connected: boolean;
  defaultAccess: McpAccessLevel;
  toolsRestricted: boolean;
  allowedTools: string[];
  tools: McpToolSpec[];
  inherited: McpAssignmentView[];
  rule: McpAssignmentView | null;
};

export type McpKeyAccess = {
  keyId: string;
  label: string;
  keyKind: KeyKind;
  serverIds: string[];
  company: string;
  chain: McpChain;
  servers: McpKeyServerAccess[];
};

export type McpKeyAccessChoice = { serverId: string } & McpAccessGrant;

export type McpCompanyServers = {
  company: { id: string; alias: string };
  servers: McpServerView[];
  canInstall: boolean;
};

export type McpEndpointScope =
  | { kind: "server"; serverId: string; instance?: string }
  | { kind: "kb"; storeId?: string }
  | { kind: "system" };

type McpAccessKeyKind = Exclude<KeyKind, "api">;

export type McpAccessKeyInput = {
  kind: McpAccessKeyKind;
  name: string;
  orgId?: string | null;
  memberId?: string | null;
  projectId?: string | null;
  userId?: string | null;
  serverIds: string[];
  access: Record<string, McpRuleAccess>;
  expiresAt?: Date | null;
  allowedIps?: string[];
  systemPermissions?: Permission[];
  knowledgeStoreIds?: string[];
  actor: string;
};

export type McpIssuedAccessKey = { keyId: string; prefix: string; secret?: string };

export type McpTokenTarget = { kind: "self" } | { kind: "member"; id: string } | { kind: "project"; id: string };

export type McpTokenTargetOption = { target: McpTokenTarget; label: string; detail: string };

export type McpGrantableServer = {
  serverId: string;
  name: string;
  description: string;
  kind: McpServerKind;
  level: McpAccessLevel;
  usefulFrom: McpAccessLevel;
  toolCount: number;
};

export type McpGrantLevel = Exclude<McpAccessLevel, "none">;

export type McpReadinessState =
  | "ready"
  | "not_available"
  | "needs_my_credential"
  | "person_only"
  | "needs_company_credential"
  | "needs_shared_signin"
  | "needs_scope"
  | "no_tools";

export type McpReadinessAction =
  | { kind: "connect_personal"; serverId: string }
  | { kind: "ask_admin" }
  | { kind: "ask_company_admin" }
  | { kind: "none" };

export type McpReadinessServer = {
  name: string;
  description: string;
  kind: McpServerKind;
  credentialMode: McpCredentialMode;
  signIn: "oauth" | "static";
};

export type McpReadinessGrant = {
  maxAccess: McpAccessLevel;
  usefulFrom: McpAccessLevel;
  toolCount: number;
  toolsAt: Record<McpGrantLevel, number>;
};

export type McpInstanceReadinessState = "ready" | "needs_scope" | "needs_my_credential" | "needs_company_credential" | "needs_shared_signin";

export type McpInstanceReadiness = McpInstanceRef & {
  state: McpInstanceReadinessState;
  lastError: string;
  checkedAt: string | null;
};

export type McpReadiness = {
  serverId: string;
  state: McpReadinessState;
  nextAction: McpReadinessAction;
  server: McpReadinessServer | null;
  grant: McpReadinessGrant | null;
  instances?: McpInstanceReadiness[];
};

export type McpDiagnosisSubject =
  | { kind: "user"; id: string }
  | { kind: "member"; id: string }
  | { kind: "project"; id: string }
  | { kind: "key"; id: string };

export type McpCredentialGap = "personal" | "person_only" | "company" | "shared";

export type McpDiagnosisStep =
  | { check: "enabled"; ok: boolean }
  | { check: "whitelist"; ok: boolean; serverIds: string[]; narrowsOnly: boolean }
  | { check: "default"; ok: boolean; usesDefault: boolean; defaultAccess: McpAccessLevel }
  | { check: "blocked"; ok: boolean; rule: McpAssignmentView | null }
  | { check: "level"; ok: boolean; level: McpAccessLevel; limitedBy: McpAccessSource | null; catalogCount: number; reachable: number }
  | { check: "allowlist"; ok: boolean; restricted: boolean; allowed: number }
  | { check: "credentials"; ok: boolean; mode: McpCredentialMode; fallback: McpCredentialFallback; missing: McpCredentialGap | null }
  | { check: "company"; ok: boolean; companyId: string }
  | { check: "ready"; ok: boolean; level: McpAccessLevel; tools: string[] };

export type McpChatInjection = {
  limit: number;
  servers: number;
  offered: number;
  injected: number;
  dropped: string[];
};

export type McpDiagnosis = {
  subject: McpDiagnosisSubject & { label: string; active: boolean; narrowsOnly: boolean };
  server: { id: string; name: string };
  steps: McpDiagnosisStep[];
  ready: boolean;
  level: McpAccessLevel;
  tools: string[];
  instances?: McpInstanceReadiness[];
  chat?: McpChatInjection;
};

export type McpTokenKnowledgeBase = { id: string; name: string };

export type McpGrantableKnowledgeBase = {
  id: string;
  name: string;
  description: string;
  scope: VectorScope;
};

type McpTokenServerGrant = { serverId: string; access: McpRuleAccess };

export type McpTokenIssue = {
  kind: McpAccessKeyKind;
  target: McpTokenTarget;
  name: string;
  servers: McpTokenServerGrant[];
  expiresAt: Date | null;
  allowedIps?: string[];
  systemPermissions?: string[];
  knowledgeStoreIds?: string[];
};

export type McpTokenStatus = "active" | "expired" | "blocked" | "paused";

type McpTokenOwnerKind = "self" | "user" | "member" | "project";

export type McpTokenView = {
  id: string;
  kind: McpAccessKeyKind;
  name: string;
  prefix: string;
  owner: { kind: McpTokenOwnerKind; label: string };
  servers: { serverId: string; name: string; access: McpRuleAccess }[];
  systemPermissions: Permission[];
  knowledgeBases: McpTokenKnowledgeBase[];
  allowedIps: string[];
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  status: McpTokenStatus;
};

export type McpTokensPage = {
  tokens: McpTokenView[];
  targets: McpTokenTargetOption[];
  systemChoices: SystemPermissionChoice[];
  canManage: boolean;
  canManageOthers: boolean;
  canEditAccess: boolean;
};

export type McpIssuedToken = { token: McpTokenView; secret: string };

export type McpEndpointInstanceEntry = {
  slug: string;
  name: string;
  scope: McpInstanceRef["scope"];
  path: string;
};

export type McpEndpointEntry = {
  id: string;
  name: string;
  title: string;
  description: string;
  tools: number;
  path: string;
  instances?: McpEndpointInstanceEntry[];
};

export type McpEndpointList = { object: "list"; data: McpEndpointEntry[] };

export type SystemMcpArea = "usage" | "catalog" | "manage" | "structure";

export type SystemPermissionChoice = { permission: Permission; area: SystemMcpArea; write: boolean };

export type McpLogLevel = "debug" | "info" | "notice" | "warning" | "error" | "critical" | "alert" | "emergency";

export type McpPage = { items: JsonMap[]; nextCursor?: string };

export type McpListenFilter = {
  toolsListChanged?: boolean;
  promptsListChanged?: boolean;
  resourcesListChanged?: boolean;
  resourceSubscriptions?: string[];
};

export type McpRpcHooks = {
  onNotification?(message: JsonRpcMessage): void;
  onRequest?(message: JsonRpcMessage): Promise<JsonMap | null>;
  onInputRequired?(requests: JsonMap): Promise<JsonMap | null>;
  progressToken?: string;
};

export type McpCapabilityKey = "view" | "useSelf" | "setupCompany" | "managePlatform" | "issueForOthers";

export type McpCapabilityReason =
  | "needsMcpRead"
  | "needsMcpConnect"
  | "needsMcpInstall"
  | "needsMcpManage"
  | "needsKeysAndTenancyManage"
  | "leaveCompanyWorkspace";

export type McpCapabilities = {
  view: boolean;
  useSelf: boolean;
  setupCompany: { all: boolean; orgIds: string[] };
  managePlatform: boolean;
  issueForOthers: boolean;
  reasons: Partial<Record<McpCapabilityKey, McpCapabilityReason>>;
};

export type McpCredentialModeChange = {
  id: string;
  credentialMode: McpCredentialMode;
  credentialFallback: McpCredentialFallback;
};

export type McpCredentialTestTarget =
  | { kind: "server" }
  | { kind: "installation"; orgId: string }
  | { kind: "personal" };

export type McpCredentialTestResult = McpProbeResult & {
  target: McpCredentialTestTarget["kind"];
  checkedAt: string;
};
