import { randomUUID } from "node:crypto";
import { GateError } from "@/lib/gateway/errors";
import { isPayloadTooLarge, readText } from "@/lib/http/api";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import {
  HEADER_MISMATCH,
  isModernVersion,
  MCP_LEGACY_PROTOCOL_VERSIONS,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  META_CAPABILITIES,
  META_SERVER,
  META_VERSION,
  METHOD_NOT_FOUND,
  NAMED_PARAMS,
  UNSUPPORTED_VERSION,
} from "@/lib/mcp/client";
import {
  adaptListed,
  adaptPromptResult,
  adaptToolCard,
  adaptToolResult,
  COMPLETIONS_CAPABILITY_SINCE,
  cursorOffset,
  ELICITATION_MODE_SINCE,
  isLogLevel,
  listenFilterOf,
  logLevelPasses,
  MCP_TOOLS_PAGE_SIZE,
  pageOf,
  since,
  STRUCTURED_SINCE,
} from "@/lib/mcp/endpoint-features";
import {
  awaitMcpReply,
  cancelMcpRequest,
  channelLogLevel,
  deliverMcpReply,
  mintMcpSession,
  openRequestState,
  readMcpSession,
  setChannelLogLevel,
  signRequestState,
  subscribeChannel,
  trackMcpRequest,
  unsubscribeChannel,
  type McpSession,
} from "@/lib/mcp/endpoint-session";
import { openMcpEventStream } from "@/lib/mcp/endpoint-stream";
import { acceptedListenFilter, openListenStream } from "@/lib/mcp/endpoint-listen";
import { decodeHeaderValue } from "@/lib/mcp/headers";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { JsonMap } from "@/types/gateway";
import type { McpListenFilter, McpLogLevel, McpPage, McpToolSpec } from "@/types/mcp";

export const MCP_ENDPOINT_MAX_BYTES = 4 * 1024 * 1024;
export const MCP_ENDPOINT_MAX_BATCH = 64;
export const MCP_DISCOVER_TTL_MS = 60 * 60 * 1000;
export const MCP_TOOLS_TTL_MS = 60 * 1000;
export const MCP_LIST_TTL_MS = 60 * 1000;
export const MCP_READ_TTL_MS = 30 * 1000;
export const MCP_TEMPLATES_TTL_MS = 5 * 60 * 1000;
export const MCP_MAX_COMPLETIONS = 100;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const GATEWAY_REFUSED = -32001;
export const SESSION_NOT_FOUND = -32001;
export const RESOURCE_NOT_FOUND = -32002;
export const REQUEST_CANCELLED = -32800;

export const STRUCTURED_CONTENT_SINCE = STRUCTURED_SINCE;

const META_LOG_LEVEL = "io.modelcontextprotocol/logLevel";
const META_SUBSCRIPTION = "io.modelcontextprotocol/subscriptionId";
const SESSION_SINCE = "2025-03-26";
const UNVERSIONED_LEGACY = "2025-03-26";
const STREAMED_METHODS = new Set(["tools/call"]);
const INPUT_METHODS = new Set(["tools/call", "resources/read", "prompts/get"]);

export function carriesStructuredContent(protocolVersion: string): boolean {
  return since(protocolVersion, STRUCTURED_SINCE);
}

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

export function toolCard(name: string, tool: McpToolSpec): JsonMap {
  const annotations: JsonMap = { ...(tool.annotations ?? {}) };
  if (tool.action === "read") Object.assign(annotations, { readOnlyHint: true });
  if (tool.action === "write") Object.assign(annotations, { readOnlyHint: false, destructiveHint: false });
  if (tool.action === "delete") Object.assign(annotations, { readOnlyHint: false, destructiveHint: true });
  return {
    name,
    ...(tool.title ? { title: tool.title } : {}),
    ...(tool.description ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.icons?.length ? { icons: tool.icons } : {}),
    ...(Object.keys(annotations).length ? { annotations } : {}),
  };
}

export type McpServerInfo = { name: string; title?: string; version: string; description?: string; icons?: JsonMap[]; websiteUrl?: string };

export type McpElicitationMode = "inline" | "retry";

export type McpCallContext = {
  protocolVersion: string;
  clientCapabilities: JsonMap;
  elicitation: McpElicitationMode | null;
  reportsProgress: boolean;
  progress(progress: number, total?: number, message?: string): void;
  log(level: McpLogLevel, data: unknown, source?: string): void;
  elicit(key: string, params: JsonMap): Promise<JsonMap | null>;
  canElicit(): boolean;
};

export type McpResourceProvider = {
  subscribe: boolean;
  listChanged: boolean;
  list(cursor: string | undefined, signal: AbortSignal): Promise<McpPage>;
  templates(cursor: string | undefined, signal: AbortSignal): Promise<McpPage>;
  read(uri: string, signal: AbortSignal, context: McpCallContext): Promise<JsonMap[]>;
  fingerprint?(signal: AbortSignal): Promise<string>;
  versions?(uris: string[], signal: AbortSignal): Promise<Map<string, string>>;
};

export type McpPromptProvider = {
  listChanged: boolean;
  list(cursor: string | undefined, signal: AbortSignal): Promise<McpPage>;
  get(name: string, args: Record<string, string>, signal: AbortSignal, context: McpCallContext): Promise<JsonMap>;
};

export type McpCompletion = { values: string[]; total?: number; hasMore?: boolean };

export type McpCompletionProvider = (
  ref: JsonMap,
  argument: { name: string; value: string },
  context: Record<string, string>,
  signal: AbortSignal,
) => Promise<McpCompletion>;

export type McpEndpointFeatures = {
  resources?: McpResourceProvider;
  prompts?: McpPromptProvider;
  complete?: McpCompletionProvider;
  info?: Partial<McpServerInfo>;
};

export type McpEndpointTools = {
  info: McpServerInfo;
  instructions?: () => Promise<string>;
  list(signal: AbortSignal): Promise<JsonMap[]>;
  call(name: string, args: JsonMap, signal: AbortSignal, protocolVersion?: string, context?: McpCallContext): Promise<JsonMap>;
  features?: () => Promise<McpEndpointFeatures>;
};

export type McpReply = { status: number; body: JsonMap | JsonMap[] | null; headers?: Record<string, string> };

export type McpTransportOptions = {
  owner: string;
  scopePath: string;
  reload: () => Promise<McpEndpointTools | null>;
};

export type McpLegacyChannel = {
  owner: string;
  channel: string;
  version: string;
  capabilities: JsonMap;
  emit?: (message: JsonMap) => boolean;
  streams: boolean;
};

export class McpEndpointError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpEndpointError";
  }
}

class InputRequired extends Error {
  constructor(
    readonly requests: JsonMap,
    readonly responses: JsonMap,
  ) {
    super("MCP_INPUT_REQUIRED");
  }
}

export function isInputRequired(err: unknown): boolean {
  return err instanceof InputRequired;
}

type Message = {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

type Exchange = {
  version: string;
  modern: boolean;
  capabilities: JsonMap;
  owner: string;
  channel: string;
  emit: ((message: JsonMap) => boolean) | null;
  logLevel: McpLogLevel | null;
  streams: boolean;
};

function isRequestId(id: unknown): id is string | number {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

export function rpcFailure(id: unknown, code: number, message: string, data?: unknown): JsonMap {
  return {
    jsonrpc: "2.0",
    id: isRequestId(id) ? id : null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function rpcSuccess(id: string | number, result: JsonMap): JsonMap {
  return { jsonrpc: "2.0", id, result };
}

function failureOf(id: string | number, err: unknown, modern = false): JsonMap {
  if (err instanceof McpEndpointError) {
    const code = modern && err.code === RESOURCE_NOT_FOUND ? INVALID_PARAMS : err.code;
    return rpcFailure(id, code, err.message, err.data);
  }
  if (err instanceof GateError) return rpcFailure(id, GATEWAY_REFUSED, err.message, { status: err.status, code: err.code });
  logger.error("mcp.endpoint_failed", errorFields(err));
  return rpcFailure(id, INTERNAL_ERROR, "Internal error");
}

export function resourceNotFound(uri: string): McpEndpointError {
  return new McpEndpointError(RESOURCE_NOT_FOUND, "Resource not found", { uri });
}

function argumentsOf(value: unknown): JsonMap {
  if (typeof value === "string") return asMap(parseJsonOrNull(value)) ?? {};
  return asMap(value) ?? {};
}

function stringArguments(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(asMap(value) ?? {})) {
    if (typeof item === "string") out[key] = item;
    else if (typeof item === "number" || typeof item === "boolean") out[key] = String(item);
  }
  return out;
}

function unsupportedVersion(id: unknown, requested: string): McpReply {
  return {
    status: 400,
    body: rpcFailure(id, UNSUPPORTED_VERSION, "Unsupported protocol version", {
      supported: MCP_SUPPORTED_PROTOCOL_VERSIONS,
      requested,
    }),
  };
}

async function instructionsOf(tools: McpEndpointTools): Promise<JsonMap> {
  const instructions = tools.instructions ? await tools.instructions() : "";
  return instructions ? { instructions } : {};
}

async function featuresOf(tools: McpEndpointTools): Promise<McpEndpointFeatures> {
  return tools.features ? tools.features() : {};
}

function capabilitiesOf(ex: Exchange, features: McpEndpointFeatures): JsonMap {
  const caps: JsonMap = { tools: { listChanged: ex.streams } };
  if (features.resources) {
    caps.resources = { subscribe: ex.streams && features.resources.subscribe, listChanged: ex.streams && features.resources.listChanged };
  }
  if (features.prompts) caps.prompts = { listChanged: ex.streams && features.prompts.listChanged };
  if (features.complete && (ex.modern || since(ex.version, COMPLETIONS_CAPABILITY_SINCE))) caps.completions = {};
  if (!ex.modern) caps.logging = {};
  return caps;
}

function serverInfoOf(tools: McpEndpointTools, features: McpEndpointFeatures, version: string): JsonMap {
  return adaptListed({ ...tools.info, ...(features.info ?? {}) }, version);
}

export function negotiatedVersion(requested: unknown): string {
  return typeof requested === "string" && MCP_LEGACY_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_LEGACY_PROTOCOL_VERSIONS[0]!;
}

async function initializeResult(tools: McpEndpointTools, params: JsonMap, ex: Exchange): Promise<JsonMap> {
  const protocolVersion = negotiatedVersion(params.protocolVersion);
  const features = await featuresOf(tools);
  const negotiated: Exchange = { ...ex, version: protocolVersion };
  return {
    protocolVersion,
    capabilities: capabilitiesOf(negotiated, features),
    serverInfo: serverInfoOf(tools, features, protocolVersion),
    ...(await instructionsOf(tools)),
  };
}

function subjectOf(method: string, params: JsonMap): unknown {
  if (method === "resources/read") return { uri: params.uri };
  return { name: params.name, arguments: params.arguments ?? null };
}

function progressTokenOf(params: JsonMap): string | number | null {
  const token = asMap(params._meta)?.progressToken;
  return typeof token === "string" || (typeof token === "number" && Number.isFinite(token)) ? token : null;
}

function elicitationOf(capabilities: JsonMap): boolean {
  return asMap(capabilities.elicitation) !== null;
}

function legacyElicitation(params: JsonMap, version: string): JsonMap {
  if (since(version, ELICITATION_MODE_SINCE)) return params;
  const rest: JsonMap = { ...params };
  delete rest.mode;
  return rest;
}

function elicitationModeOf(method: string, ex: Exchange): McpElicitationMode | null {
  if (!elicitationOf(ex.capabilities)) return null;
  if (ex.modern) return INPUT_METHODS.has(method) && ex.owner ? "retry" : null;
  return ex.emit && ex.channel && since(ex.version, STRUCTURED_SINCE) ? "inline" : null;
}

function callContext(method: string, params: JsonMap, ex: Exchange, signal: AbortSignal): McpCallContext {
  const token = progressTokenOf(params);
  let last = Number.NEGATIVE_INFINITY;
  const stateToken = typeof params.requestState === "string" ? params.requestState : "";
  const prior = ex.modern && stateToken && ex.owner ? openRequestState(stateToken, ex.owner, method, subjectOf(method, params)) : null;
  const answers: JsonMap = { ...(prior ?? {}), ...(prior ? (asMap(params.inputResponses) ?? {}) : {}) };
  const elicitation = elicitationModeOf(method, ex);
  const canElicit = () => elicitation !== null;
  return {
    protocolVersion: ex.version,
    clientCapabilities: ex.capabilities,
    elicitation,
    reportsProgress: Boolean(ex.emit) && token !== null,
    canElicit,
    progress(progress, total, message) {
      if (!ex.emit || token === null || !Number.isFinite(progress) || progress <= last) return;
      last = progress;
      ex.emit({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress,
          ...(typeof total === "number" && Number.isFinite(total) ? { total } : {}),
          ...(message && since(ex.version, COMPLETIONS_CAPABILITY_SINCE) ? { message } : {}),
        },
      });
    },
    log(level, data, source) {
      if (!ex.emit || !logLevelPasses(level, ex.logLevel)) return;
      ex.emit({ jsonrpc: "2.0", method: "notifications/message", params: { level, data, ...(source ? { logger: source } : {}) } });
    },
    async elicit(key, request) {
      if (!canElicit()) return null;
      if (ex.modern) {
        const answer = asMap(answers[key]);
        if (answer) return answer;
        throw new InputRequired({ [key]: { method: "elicitation/create", params: request } }, answers);
      }
      const id = `hub-${randomUUID()}`;
      const waiting = awaitMcpReply(ex.channel, id, signal);
      if (!ex.emit!({ jsonrpc: "2.0", id, method: "elicitation/create", params: legacyElicitation(request, ex.version) })) {
        waiting.catch(() => undefined);
        return null;
      }
      const reply = await waiting;
      return asMap(reply.result) ?? { action: "cancel" };
    },
  };
}

function inputRequiredResult(err: InputRequired, method: string, params: JsonMap, ex: Exchange): JsonMap {
  const state = signRequestState(ex.owner, method, subjectOf(method, params), err.responses);
  if (!state) throw new McpEndpointError(INVALID_PARAMS, "Too much elicited input for one request");
  return { resultType: "input_required", inputRequests: err.requests, requestState: state };
}

function listParams(params: JsonMap): string | undefined {
  if (params.cursor === undefined || params.cursor === null) return undefined;
  if (typeof params.cursor !== "string") throw new McpEndpointError(INVALID_PARAMS, "Invalid cursor");
  return params.cursor;
}

function cacheHints(ex: Exchange, ttlMs: number, scope: "public" | "private" = "private"): JsonMap {
  return ex.modern ? { ttlMs, cacheScope: scope } : {};
}

function pageResult(key: string, page: McpPage, ex: Exchange, ttlMs: number, adapt: (item: JsonMap) => JsonMap): JsonMap {
  return {
    [key]: page.items.map(adapt),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...cacheHints(ex, ttlMs),
  };
}

async function listTools(tools: McpEndpointTools, params: JsonMap, ex: Exchange, signal: AbortSignal): Promise<JsonMap> {
  const offset = cursorOffset(listParams(params));
  if (offset === null) throw new McpEndpointError(INVALID_PARAMS, "Invalid cursor");
  const page = pageOf(await tools.list(signal), offset, MCP_TOOLS_PAGE_SIZE);
  return pageResult("tools", page, ex, MCP_TOOLS_TTL_MS, (card) => adaptToolCard(card, ex.version));
}

async function withInput(method: string, params: JsonMap, ex: Exchange, work: () => Promise<JsonMap>): Promise<JsonMap> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof InputRequired) return inputRequiredResult(err, method, params, ex);
    throw err;
  }
}

async function callTool(tools: McpEndpointTools, params: JsonMap, ex: Exchange, signal: AbortSignal): Promise<JsonMap> {
  const name = typeof params.name === "string" ? params.name : "";
  if (!name) throw new McpEndpointError(INVALID_PARAMS, "Missing tool name");
  const context = callContext("tools/call", params, ex, signal);
  return withInput("tools/call", params, ex, async () =>
    adaptToolResult(await tools.call(name, argumentsOf(params.arguments), signal, ex.version, context), ex.version),
  );
}

function requireFeature<T>(feature: T | undefined, method: string): T {
  if (!feature) throw new McpEndpointError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  return feature;
}

function uriOf(params: JsonMap): string {
  const uri = typeof params.uri === "string" ? params.uri : "";
  if (!uri || uri.length > 4_096) throw new McpEndpointError(INVALID_PARAMS, "Missing or invalid uri");
  return uri;
}

async function resourceMethod(method: string, tools: McpEndpointTools, params: JsonMap, ex: Exchange, signal: AbortSignal): Promise<JsonMap> {
  const resources = requireFeature((await featuresOf(tools)).resources, method);
  if (method === "resources/list") {
    return pageResult("resources", await resources.list(listParams(params), signal), ex, MCP_LIST_TTL_MS, (item) =>
      adaptListed(item, ex.version),
    );
  }
  if (method === "resources/templates/list") {
    const page = await resources.templates(listParams(params), signal);
    return pageResult("resourceTemplates", page, ex, MCP_TEMPLATES_TTL_MS, (item) => adaptListed(item, ex.version));
  }
  const uri = uriOf(params);
  if (method === "resources/read") {
    const context = callContext(method, params, ex, signal);
    return withInput(method, params, ex, async () => ({
      contents: await resources.read(uri, signal, context),
      ...cacheHints(ex, MCP_READ_TTL_MS),
    }));
  }
  if (ex.modern || !resources.subscribe) throw new McpEndpointError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  if (method === "resources/subscribe") {
    if (ex.channel && !subscribeChannel(ex.channel, uri)) throw new McpEndpointError(INVALID_PARAMS, "Too many resource subscriptions");
    return {};
  }
  unsubscribeChannel(ex.channel, uri);
  return {};
}

async function promptMethod(method: string, tools: McpEndpointTools, params: JsonMap, ex: Exchange, signal: AbortSignal): Promise<JsonMap> {
  const prompts = requireFeature((await featuresOf(tools)).prompts, method);
  if (method === "prompts/list") {
    return pageResult("prompts", await prompts.list(listParams(params), signal), ex, MCP_LIST_TTL_MS, (item) => adaptListed(item, ex.version));
  }
  const name = typeof params.name === "string" ? params.name : "";
  if (!name) throw new McpEndpointError(INVALID_PARAMS, "Missing prompt name");
  const context = callContext(method, params, ex, signal);
  return withInput(method, params, ex, async () =>
    adaptPromptResult(await prompts.get(name, stringArguments(params.arguments), signal, context), ex.version),
  );
}

async function completeMethod(tools: McpEndpointTools, params: JsonMap, signal: AbortSignal): Promise<JsonMap> {
  const complete = requireFeature((await featuresOf(tools)).complete, "completion/complete");
  const ref = asMap(params.ref);
  const argument = asMap(params.argument);
  if (!ref || typeof ref.type !== "string" || typeof argument?.name !== "string") {
    throw new McpEndpointError(INVALID_PARAMS, "Missing ref or argument");
  }
  const value = typeof argument.value === "string" ? argument.value : "";
  const context = stringArguments(asMap(params.context)?.arguments);
  const found = await complete(ref, { name: argument.name, value }, context, signal);
  const values = found.values.slice(0, MCP_MAX_COMPLETIONS);
  return {
    completion: {
      values,
      ...(found.total === undefined ? {} : { total: found.total }),
      hasMore: Boolean(found.hasMore) || found.values.length > values.length,
    },
  };
}

function setLevel(params: JsonMap, ex: Exchange): JsonMap {
  if (!isLogLevel(params.level)) throw new McpEndpointError(INVALID_PARAMS, "Invalid log level");
  setChannelLogLevel(ex.channel, params.level);
  return {};
}

async function discoverResult(tools: McpEndpointTools, ex: Exchange): Promise<JsonMap> {
  const features = await featuresOf(tools);
  return {
    supportedVersions: MCP_SUPPORTED_PROTOCOL_VERSIONS,
    capabilities: capabilitiesOf(ex, features),
    ...(await instructionsOf(tools)),
    ttlMs: MCP_DISCOVER_TTL_MS,
    cacheScope: "public",
    _meta: { [META_SERVER]: serverInfoOf(tools, features, ex.version) },
  };
}

async function dispatch(method: string, params: JsonMap, tools: McpEndpointTools, ex: Exchange, signal: AbortSignal): Promise<JsonMap | null> {
  if (method === "tools/list") return listTools(tools, params, ex, signal);
  if (method === "tools/call") return callTool(tools, params, ex, signal);
  if (method.startsWith("resources/")) {
    if (!["resources/list", "resources/templates/list", "resources/read", "resources/subscribe", "resources/unsubscribe"].includes(method))
      return null;
    return resourceMethod(method, tools, params, ex, signal);
  }
  if (method === "prompts/list" || method === "prompts/get") return promptMethod(method, tools, params, ex, signal);
  if (method === "completion/complete") return completeMethod(tools, params, signal);
  if (ex.modern) return method === "server/discover" ? discoverResult(tools, ex) : null;
  if (method === "ping") return {};
  if (method === "logging/setLevel") return setLevel(params, ex);
  return null;
}

function legacyExchange(channel: Partial<McpLegacyChannel>, version: string): Exchange {
  return {
    version,
    modern: false,
    capabilities: channel.capabilities ?? {},
    owner: channel.owner ?? "",
    channel: channel.channel ?? "",
    emit: channel.emit ?? null,
    logLevel: channelLogLevel(channel.channel ?? ""),
    streams: channel.streams ?? false,
  };
}

function handleNotification(message: Message, ex: Exchange): void {
  if (message.method !== "notifications/cancelled") return;
  cancelMcpRequest(ex.channel, asMap(message.params)?.requestId);
}

async function legacyRequest(
  id: string | number,
  method: string,
  params: JsonMap,
  tools: McpEndpointTools,
  ex: Exchange,
  signal: AbortSignal,
): Promise<JsonMap | null> {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const release = trackMcpRequest(ex.channel, id, controller);
  try {
    if (method === "initialize") return rpcSuccess(id, await initializeResult(tools, params, ex));
    const result = await dispatch(method, params, tools, ex, combined);
    if (controller.signal.aborted) return rpcFailure(id, REQUEST_CANCELLED, "Request cancelled");
    return result ? rpcSuccess(id, result) : rpcFailure(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  } catch (err) {
    if (controller.signal.aborted) return rpcFailure(id, REQUEST_CANCELLED, "Request cancelled");
    return failureOf(id, err);
  } finally {
    release();
  }
}

async function answerLegacyMessage(raw: unknown, tools: McpEndpointTools, signal: AbortSignal, ex: Exchange): Promise<JsonMap | null> {
  const message = asMap(raw) as Message | null;
  if (!message || (message as JsonMap).jsonrpc !== "2.0") return rpcFailure(null, INVALID_REQUEST, "Invalid Request");
  if (message.method === undefined) {
    if (message.result === undefined && message.error === undefined) return rpcFailure(message.id, INVALID_REQUEST, "Invalid Request");
    deliverMcpReply(ex.channel, message as JsonMap);
    return null;
  }
  if (typeof message.method !== "string") return rpcFailure(message.id, INVALID_REQUEST, "Invalid Request");
  if (message.id === undefined) {
    handleNotification(message, ex);
    return null;
  }
  if (!isRequestId(message.id)) return rpcFailure(null, INVALID_REQUEST, "Invalid request id");
  return legacyRequest(message.id, message.method, asMap(message.params) ?? {}, tools, ex, signal);
}

export async function answerLegacy(
  raw: unknown,
  tools: McpEndpointTools,
  signal: AbortSignal,
  protocolVersion = "",
  channel: Partial<McpLegacyChannel> = {},
): Promise<JsonMap | null> {
  return answerLegacyMessage(raw, tools, signal, legacyExchange(channel, protocolVersion || channel.version || UNVERSIONED_LEGACY));
}

export async function answerLegacyBatch(
  raw: unknown,
  tools: McpEndpointTools,
  signal: AbortSignal,
  protocolVersion = "",
  channel: Partial<McpLegacyChannel> = {},
): Promise<JsonMap[]> {
  if (!Array.isArray(raw)) {
    const reply = await answerLegacy(raw, tools, signal, protocolVersion, channel);
    return reply ? [reply] : [];
  }
  if (!raw.length || raw.length > MCP_ENDPOINT_MAX_BATCH) return [rpcFailure(null, INVALID_REQUEST, "Invalid batch")];
  const replies = await Promise.all(raw.map((item) => answerLegacy(item, tools, signal, protocolVersion, channel)));
  return replies.filter((reply): reply is JsonMap => reply !== null);
}

function headerMismatch(headers: Headers, version: string, method: string, params: JsonMap): string {
  const headerVersion = headers.get("mcp-protocol-version");
  if (headerVersion !== version) return `MCP-Protocol-Version header ${headerVersion === null ? "is missing" : "does not match the body"}`;
  const headerMethod = headers.get("mcp-method");
  if (headerMethod !== method) return `Mcp-Method header ${headerMethod === null ? "is missing" : "does not match the body"}`;
  const nameKey = NAMED_PARAMS[method];
  if (!nameKey) return "";
  const headerName = headers.get("mcp-name");
  if (headerName === null) return "Mcp-Name header is missing";
  return decodeHeaderValue(headerName) === params[nameKey] ? "" : "Mcp-Name header does not match the body";
}

type ModernPlan =
  | { kind: "reply"; reply: McpReply }
  | { kind: "run"; id: string | number; method: string; params: JsonMap; ex: Exchange }
  | { kind: "listen"; id: string | number; filter: McpListenFilter; ex: Exchange };

function modernPlan(message: Message, version: string, headers: Headers, owner: string, streams: boolean): ModernPlan {
  if (message.id === undefined) return { kind: "reply", reply: { status: 202, body: null } };
  if (!isRequestId(message.id)) return { kind: "reply", reply: { status: 400, body: rpcFailure(null, INVALID_REQUEST, "Invalid request id") } };
  const id = message.id;
  const method = message.method as string;
  const params = asMap(message.params) ?? {};
  const mismatch = headerMismatch(headers, version, method, params);
  if (mismatch) return { kind: "reply", reply: { status: 400, body: rpcFailure(id, HEADER_MISMATCH, `Header mismatch: ${mismatch}`) } };
  if (version !== MCP_PROTOCOL_VERSION) return { kind: "reply", reply: unsupportedVersion(id, version) };
  const meta = asMap(params._meta) ?? {};
  const capabilities = asMap(meta[META_CAPABILITIES]);
  if (!capabilities)
    return { kind: "reply", reply: { status: 400, body: rpcFailure(id, INVALID_PARAMS, `Missing _meta.${META_CAPABILITIES}`) } };
  const level = meta[META_LOG_LEVEL];
  const ex: Exchange = {
    version,
    modern: true,
    capabilities,
    owner,
    channel: "",
    emit: null,
    logLevel: isLogLevel(level) ? level : null,
    streams,
  };
  if (method === "subscriptions/listen") {
    if (!streams) return { kind: "reply", reply: { status: 404, body: rpcFailure(id, METHOD_NOT_FOUND, `Method not found: ${method}`) } };
    return { kind: "listen", id, filter: listenFilterOf(params.notifications), ex };
  }
  return { kind: "run", id, method, params, ex };
}

async function runModern(
  id: string | number,
  method: string,
  params: JsonMap,
  tools: McpEndpointTools,
  ex: Exchange,
  signal: AbortSignal,
): Promise<McpReply> {
  try {
    const result = await dispatch(method, params, tools, ex, signal);
    if (!result) return { status: 404, body: rpcFailure(id, METHOD_NOT_FOUND, `Method not found: ${method}`) };
    const meta = { ...(asMap(result._meta) ?? {}), [META_SERVER]: tools.info };
    return { status: 200, body: rpcSuccess(id, { resultType: "complete", ...result, _meta: meta }) };
  } catch (err) {
    return { status: 200, body: failureOf(id, err, true) };
  }
}

function legacyHeaderProblem(headers: Headers, method: unknown): McpReply | null {
  const headerVersion = headers.get("mcp-protocol-version");
  if (headerVersion === null || method === "initialize" || MCP_LEGACY_PROTOCOL_VERSIONS.includes(headerVersion)) return null;
  if (isModernVersion(headerVersion)) {
    return { status: 400, body: rpcFailure(null, HEADER_MISMATCH, `Header mismatch: request body has no _meta.${META_VERSION}`) };
  }
  return unsupportedVersion(null, headerVersion);
}

function modernVersionOf(message: Message | null): string | null {
  const version = asMap(asMap(message?.params)?._meta)?.[META_VERSION];
  return typeof version === "string" && typeof message?.method === "string" ? version : null;
}

export async function answerMcp(raw: unknown, headers: Headers, tools: McpEndpointTools, signal: AbortSignal): Promise<McpReply> {
  const legacyVersion = headers.get("mcp-protocol-version") ?? "";
  if (Array.isArray(raw)) {
    const replies = await answerLegacyBatch(raw, tools, signal, legacyVersion);
    return replies.length ? { status: 200, body: replies } : { status: 202, body: null };
  }
  const message = asMap(raw) as Message | null;
  if (!message || (message as JsonMap).jsonrpc !== "2.0") return { status: 400, body: rpcFailure(null, INVALID_REQUEST, "Invalid Request") };
  const modernVersion = modernVersionOf(message);
  if (modernVersion !== null) {
    const plan = modernPlan(message, modernVersion, headers, "", false);
    if (plan.kind === "reply") return plan.reply;
    if (plan.kind === "listen") return { status: 404, body: rpcFailure(plan.id, METHOD_NOT_FOUND, "Method not found: subscriptions/listen") };
    return runModern(plan.id, plan.method, plan.params, tools, plan.ex, signal);
  }
  const problem = legacyHeaderProblem(headers, message.method);
  if (problem) return problem;
  const reply = await answerLegacy(message, tools, signal, legacyVersion);
  if (!reply) return { status: 202, body: null };
  const invalid = asMap(reply.error)?.code === INVALID_REQUEST;
  return { status: invalid ? 400 : 200, body: reply };
}

export async function readMcpMessage(req: Request): Promise<unknown> {
  let text: string;
  try {
    text = await readText(req, MCP_ENDPOINT_MAX_BYTES);
  } catch (err) {
    if (isPayloadTooLarge(err)) throw new GateError(413, "payload_too_large", "request body is too large");
    throw err;
  }
  const parsed = parseJsonOrNull(text);
  if (parsed === null) throw new McpEndpointError(PARSE_ERROR, "Parse error");
  return parsed;
}

export function mcpReplyResponse(reply: McpReply): Response {
  if (reply.body === null) return new Response(null, { status: reply.status, headers: reply.headers });
  return Response.json(reply.body, { status: reply.status, headers: reply.headers });
}

export function acceptsEventStream(req: Request): boolean {
  return (req.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");
}

function sessionMissing(): Response {
  return Response.json(rpcFailure(null, SESSION_NOT_FOUND, "Session not found"), { status: 404 });
}

export function mcpChannelKey(owner: string, scopePath: string): string {
  return owner ? `${owner}|${scopePath}` : "";
}

export function sessionOf(req: Request, options: McpTransportOptions): McpSession | null | "missing" {
  const header = req.headers.get("mcp-session-id")?.trim() ?? "";
  if (!header) return null;
  return readMcpSession(header, options.owner, options.scopePath) ?? "missing";
}

function streamRun(
  req: Request,
  work: (emit: (message: JsonMap) => boolean, signal: AbortSignal) => Promise<JsonMap | null>,
  headers: Record<string, string> = {},
): Response {
  const stream = openMcpEventStream(req.signal, headers);
  void work(stream.send, AbortSignal.any([req.signal, stream.signal]))
    .then((final) => {
      if (final) stream.send(final);
    })
    .catch((err) => {
      logger.error("mcp.endpoint_stream_failed", errorFields(err));
    })
    .finally(() => stream.close());
  return stream.response;
}

function wantsStream(req: Request, method: string): boolean {
  return STREAMED_METHODS.has(method) && acceptsEventStream(req);
}

async function serveModern(
  req: Request,
  message: Message,
  version: string,
  tools: McpEndpointTools,
  options?: McpTransportOptions,
): Promise<Response> {
  const plan = modernPlan(message, version, req.headers, options?.owner ?? "", Boolean(options));
  if (plan.kind === "reply") return mcpReplyResponse(plan.reply);
  if (plan.kind === "listen") {
    return openListenStream({
      signal: req.signal,
      owner: options!.owner,
      reload: options!.reload,
      filter: () => plan.filter,
      accepted: (features) => acceptedListenFilter(plan.filter, features),
      meta: { [META_SUBSCRIPTION]: plan.id },
      acknowledge: true,
    });
  }
  if (!wantsStream(req, plan.method)) return mcpReplyResponse(await runModern(plan.id, plan.method, plan.params, tools, plan.ex, req.signal));
  return streamRun(req, async (emit, signal) => {
    const reply = await runModern(plan.id, plan.method, plan.params, tools, { ...plan.ex, emit }, signal);
    return signal.aborted ? null : (reply.body as JsonMap);
  });
}

async function serveLegacy(req: Request, message: Message, tools: McpEndpointTools, options?: McpTransportOptions): Promise<Response> {
  const problem = legacyHeaderProblem(req.headers, message.method);
  if (problem) return mcpReplyResponse(problem);
  const session = options ? sessionOf(req, options) : null;
  if (session === "missing") return sessionMissing();
  const params = asMap(message.params) ?? {};
  const initialize = message.method === "initialize";
  const version = initialize ? negotiatedVersion(params.protocolVersion) : (req.headers.get("mcp-protocol-version") ?? session?.version ?? "");
  const channel: Partial<McpLegacyChannel> = {
    owner: options?.owner ?? "",
    channel: session?.id ?? mcpChannelKey(options?.owner ?? "", options?.scopePath ?? ""),
    version,
    capabilities: session?.capabilities ?? (initialize ? (asMap(params.capabilities) ?? {}) : {}),
    streams: Boolean(options),
  };
  if (typeof message.method === "string" && isRequestId(message.id) && wantsStream(req, message.method)) {
    return streamRun(req, (emit, signal) => answerLegacy(message, tools, signal, version, { ...channel, emit }));
  }
  const reply = await answerLegacy(message, tools, req.signal, version, channel);
  if (!reply) return new Response(null, { status: 202 });
  const invalid = asMap(reply.error)?.code === INVALID_REQUEST;
  const headers: Record<string, string> = {};
  if (initialize && options && reply.result && since(version, SESSION_SINCE)) {
    headers["Mcp-Session-Id"] = mintMcpSession(options.owner, options.scopePath, version, params.capabilities);
  }
  return mcpReplyResponse({ status: invalid ? 400 : 200, body: reply, headers });
}

export async function serveMcpPost(req: Request, tools: McpEndpointTools, options?: McpTransportOptions): Promise<Response> {
  let raw: unknown;
  try {
    raw = await readMcpMessage(req);
  } catch (err) {
    if (err instanceof McpEndpointError) return mcpReplyResponse({ status: 400, body: rpcFailure(null, err.code, err.message) });
    throw err;
  }
  if (Array.isArray(raw)) {
    const session = options ? sessionOf(req, options) : null;
    if (session === "missing") return sessionMissing();
    const version = req.headers.get("mcp-protocol-version") ?? session?.version ?? "";
    const replies = await answerLegacyBatch(raw, tools, req.signal, version, {
      owner: options?.owner ?? "",
      channel: session?.id ?? mcpChannelKey(options?.owner ?? "", options?.scopePath ?? ""),
      capabilities: session?.capabilities ?? {},
      streams: Boolean(options),
    });
    return mcpReplyResponse(replies.length ? { status: 200, body: replies } : { status: 202, body: null });
  }
  const message = asMap(raw) as Message | null;
  if (!message || (message as JsonMap).jsonrpc !== "2.0")
    return mcpReplyResponse({ status: 400, body: rpcFailure(null, INVALID_REQUEST, "Invalid Request") });
  const modernVersion = modernVersionOf(message);
  if (modernVersion !== null) return serveModern(req, message, modernVersion, tools, options);
  return serveLegacy(req, message, tools, options);
}

export function methodNotAllowed(allow = "POST"): Response {
  return Response.json(rpcFailure(null, INVALID_REQUEST, "Method not allowed"), { status: 405, headers: { Allow: allow } });
}
