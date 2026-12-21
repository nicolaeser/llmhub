import "server-only";
import { randomUUID } from "node:crypto";
import { open } from "@/lib/crypto";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { eraOf } from "@/lib/mcp/client";
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  isInputRequired,
  McpEndpointError,
  RESOURCE_NOT_FOUND,
  resourceNotFound,
  type McpCallContext,
  type McpCompletion,
  type McpEndpointFeatures,
} from "@/lib/mcp/endpoint";
import { McpError, mcpErrorCode } from "@/lib/mcp/errors";
import { connectionOf, mcpClientFor, rememberRecordConnection } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import type { JsonMap } from "@/types/gateway";
import type { JsonRpcMessage, McpPage, McpRpcHooks, McpServerRecord } from "@/types/mcp";

export const UPSTREAM_CAPABILITIES_TTL_MS = 5 * 60 * 1000;
export const UPSTREAM_FAILURE_TTL_MS = 30 * 1000;
export const UPSTREAM_DESCRIBE_TIMEOUT_MS = 10_000;
export const UPSTREAM_MAX_LIST_ITEMS = 500;
export const UPSTREAM_MAX_CONTENTS = 64;
export const UPSTREAM_MAX_COMPLETIONS = 100;
export const UPSTREAM_ELICITING_TIMEOUT_MS = 270_000;

const MIN_SCRUB_LENGTH = 8;
const SCRUBBED = "redacted";
const MEMO_LIMIT = 500;

type Described = { at: number; capabilities: JsonMap | null };

const holder = globalThis as typeof globalThis & { __llmhubMcpUpstream?: Map<string, Described> };

function memo(): Map<string, Described> {
  holder.__llmhubMcpUpstream ??= new Map();
  return holder.__llmhubMcpUpstream;
}

function asMap(value: unknown): JsonMap | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

export function memoKey(record: Pick<McpServerRecord, "id" | "url" | "credentialId" | "installationId">): string {
  return `${record.id}\u0000${record.url}\u0000${record.credentialId ?? record.installationId ?? "server"}`;
}

export function forgetUpstream(serverId: string): void {
  for (const key of memo().keys()) if (key.startsWith(`${serverId}\u0000`)) memo().delete(key);
}

export function forgetUpstreamCredential(serverId: string, credentialId: string): void {
  const prefix = `${serverId}\u0000`;
  const suffix = `\u0000${credentialId}`;
  for (const key of memo().keys()) if (key.startsWith(prefix) && key.endsWith(suffix)) memo().delete(key);
}

function secretsOf(record: McpServerRecord): string[] {
  const secret = record.authSecret ? open(record.authSecret) : "";
  if (secret.length < MIN_SCRUB_LENGTH) return [];
  return [secret, Buffer.from(secret).toString("base64"), encodeURIComponent(secret)].filter((value) => value.length >= MIN_SCRUB_LENGTH);
}

export function scrubRecordSecrets<T>(record: McpServerRecord, value: T): T {
  return scrubSecrets(value, secretsOf(record));
}

export function scrubSecrets<T>(value: T, secrets: string[]): T {
  if (!secrets.length) return value;
  let text = JSON.stringify(value);
  let changed = false;
  for (const secret of secrets) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (!text.includes(escaped)) continue;
    text = text.split(escaped).join(SCRUBBED);
    changed = true;
  }
  return changed ? (JSON.parse(text) as T) : value;
}

async function withUpstream<T>(
  record: McpServerRecord,
  signal: AbortSignal,
  work: (client: ReturnType<typeof mcpClientFor>) => Promise<T>,
  capabilities?: JsonMap,
): Promise<T> {
  const client = mcpClientFor(record, guardedFetch(record.internal), { capabilities });
  try {
    return await work(client);
  } finally {
    await client.close();
    const connection = client.connection;
    if (connection && (connection.transport !== record.transport || connection.protocolVersion !== record.protocolVersion)) {
      await rememberRecordConnection(record, connection).catch((err) =>
        logger.warn("mcp.connection_store_failed", { serverId: record.id, ...errorFields(err) }),
      );
    }
  }
}

export async function upstreamCapabilities(record: McpServerRecord, now = Date.now()): Promise<JsonMap | null> {
  const key = memoKey(record);
  const known = memo().get(key);
  if (known && now - known.at < (known.capabilities ? UPSTREAM_CAPABILITIES_TTL_MS : UPSTREAM_FAILURE_TTL_MS)) return known.capabilities;
  let capabilities: JsonMap | null = null;
  try {
    const signal = AbortSignal.timeout(UPSTREAM_DESCRIBE_TIMEOUT_MS);
    capabilities = await withUpstream(record, signal, (client) => client.describe(signal));
  } catch (err) {
    logger.warn("mcp.upstream_describe_failed", { serverId: record.id, code: mcpErrorCode(err) });
  }
  memo().set(key, { at: now, capabilities });
  while (memo().size > MEMO_LIMIT) {
    const oldest = memo().keys().next().value;
    if (oldest === undefined) break;
    memo().delete(oldest);
  }
  return capabilities;
}

function rpcCodeOf(err: unknown): number | null {
  return err instanceof McpError ? err.rpcCode : null;
}

function upstreamFailure(err: unknown, method: string): Error {
  if (err instanceof McpEndpointError || isInputRequired(err)) return err as Error;
  const code = mcpErrorCode(err);
  logger.warn("mcp.upstream_call", { method, ok: false, code });
  return new McpEndpointError(INTERNAL_ERROR, `The upstream MCP server failed (${code}).`);
}

function itemsOf(raw: unknown, limit: number): JsonMap[] {
  return (Array.isArray(raw) ? raw : []).flatMap((item) => (asMap(item) ? [asMap(item)!] : [])).slice(0, limit);
}

function cursorOf(raw: unknown): string | undefined {
  return typeof raw === "string" && raw && raw.length <= 1_024 ? raw : undefined;
}

function formElicitation(method: unknown, raw: unknown): JsonMap | null {
  const params = method === "elicitation/create" ? asMap(raw) : null;
  if (!params || (params.mode !== undefined && params.mode !== "form") || typeof params.message !== "string") return null;
  return asMap(params.requestedSchema) ? params : null;
}

function elicitationRequest(message: JsonRpcMessage): JsonMap | null {
  return formElicitation(message.method, message.params);
}

export function upstreamCapabilitiesFor(record: McpServerRecord, context?: McpCallContext): JsonMap | undefined {
  if (!context?.elicitation) return undefined;
  if (context.elicitation === "inline" || eraOf(connectionOf(record)) === "modern") return { elicitation: { form: {} } };
  return undefined;
}

export function relayHooks(context?: McpCallContext): McpRpcHooks | undefined {
  if (!context) return undefined;
  const token = context.reportsProgress ? `llmhub-${randomUUID()}` : undefined;
  return {
    ...(token ? { progressToken: token } : {}),
    onNotification(message) {
      const params = asMap(message.params) ?? {};
      if (message.method === "notifications/progress" && token && params.progressToken === token && typeof params.progress === "number") {
        context.progress(
          params.progress,
          typeof params.total === "number" ? params.total : undefined,
          typeof params.message === "string" ? params.message : undefined,
        );
      }
      if (message.method === "notifications/message" && typeof params.level === "string") {
        const level = params.level as Parameters<McpCallContext["log"]>[0];
        context.log(level, params.data, typeof params.logger === "string" ? params.logger : undefined);
      }
    },
    async onRequest(message) {
      const request = elicitationRequest(message);
      if (!request || context.elicitation !== "inline") return null;
      return context.elicit(`upstream-${String(message.id)}`, request);
    },
    async onInputRequired(requests) {
      const responses: JsonMap = {};
      for (const [key, raw] of Object.entries(requests)) {
        const request = asMap(raw);
        const params = formElicitation(request?.method, request?.params);
        if (!params) return null;
        const answer = await context.elicit(`upstream:${key}`, params);
        if (!answer) return null;
        responses[key] = answer;
      }
      return responses;
    },
  };
}

function resourceFeatures(record: McpServerRecord, secrets: string[]): NonNullable<McpEndpointFeatures["resources"]> {
  const list = async (method: string, key: string, cursor: string | undefined, signal: AbortSignal): Promise<McpPage> => {
    try {
      const result = await withUpstream(record, signal, (client) => client.rpc(method, cursor ? { cursor } : {}, signal));
      const nextCursor = cursorOf(result.nextCursor);
      return scrubSecrets({ items: itemsOf(result[key], UPSTREAM_MAX_LIST_ITEMS), ...(nextCursor ? { nextCursor } : {}) }, secrets);
    } catch (err) {
      throw upstreamFailure(err, method);
    }
  };
  return {
    subscribe: false,
    listChanged: false,
    list: (cursor, signal) => list("resources/list", "resources", cursor, signal),
    templates: (cursor, signal) => list("resources/templates/list", "resourceTemplates", cursor, signal),
    async read(uri, signal, context) {
      try {
        const result = await withUpstream(
          record,
          signal,
          (client) => client.rpc("resources/read", { uri }, signal, relayHooks(context)),
          upstreamCapabilitiesFor(record, context),
        );
        const contents = itemsOf(result.contents, UPSTREAM_MAX_CONTENTS);
        if (!contents.length) throw resourceNotFound(uri);
        return scrubSecrets(contents, secrets);
      } catch (err) {
        const code = rpcCodeOf(err);
        if (code === RESOURCE_NOT_FOUND || code === INVALID_PARAMS) throw resourceNotFound(uri);
        throw upstreamFailure(err, "resources/read");
      }
    },
  };
}

function promptFeatures(record: McpServerRecord, secrets: string[]): NonNullable<McpEndpointFeatures["prompts"]> {
  return {
    listChanged: false,
    async list(cursor, signal) {
      try {
        const result = await withUpstream(record, signal, (client) => client.rpc("prompts/list", cursor ? { cursor } : {}, signal));
        const nextCursor = cursorOf(result.nextCursor);
        return scrubSecrets({ items: itemsOf(result.prompts, UPSTREAM_MAX_LIST_ITEMS), ...(nextCursor ? { nextCursor } : {}) }, secrets);
      } catch (err) {
        throw upstreamFailure(err, "prompts/list");
      }
    },
    async get(name, args, signal, context) {
      try {
        const result = await withUpstream(
          record,
          signal,
          (client) => client.rpc("prompts/get", { name, arguments: args }, signal, relayHooks(context)),
          upstreamCapabilitiesFor(record, context),
        );
        return scrubSecrets(
          {
            ...(typeof result.description === "string" ? { description: result.description } : {}),
            messages: itemsOf(result.messages, UPSTREAM_MAX_CONTENTS),
          },
          secrets,
        );
      } catch (err) {
        if (rpcCodeOf(err) === INVALID_PARAMS) throw new McpEndpointError(INVALID_PARAMS, `Unknown prompt or invalid arguments: ${name}`);
        throw upstreamFailure(err, "prompts/get");
      }
    },
  };
}

function completionFeature(record: McpServerRecord): NonNullable<McpEndpointFeatures["complete"]> {
  return async (ref, argument, context, signal): Promise<McpCompletion> => {
    try {
      const params: JsonMap = { ref, argument, ...(Object.keys(context).length ? { context: { arguments: context } } : {}) };
      const result = await withUpstream(record, signal, (client) => client.rpc("completion/complete", params, signal));
      const completion = asMap(result.completion) ?? {};
      const values = (Array.isArray(completion.values) ? completion.values : [])
        .filter((value): value is string => typeof value === "string")
        .slice(0, UPSTREAM_MAX_COMPLETIONS);
      return {
        values,
        ...(typeof completion.total === "number" ? { total: completion.total } : {}),
        hasMore: completion.hasMore === true,
      };
    } catch {
      return { values: [] };
    }
  };
}

export function upstreamFeatures(record: McpServerRecord, capabilities: JsonMap | null): McpEndpointFeatures {
  if (!capabilities) return {};
  const secrets = secretsOf(record);
  const prompts = asMap(capabilities.prompts);
  const resources = asMap(capabilities.resources);
  const completions = asMap(capabilities.completions);
  return {
    ...(resources ? { resources: resourceFeatures(record, secrets) } : {}),
    ...(prompts ? { prompts: promptFeatures(record, secrets) } : {}),
    ...(completions ? { complete: completionFeature(record) } : {}),
  };
}
