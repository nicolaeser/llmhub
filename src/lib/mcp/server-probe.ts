import "server-only";
import db from "@/lib/db/prisma";
import type { JsonValue } from "@/lib/db/types";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { companyOf } from "@/lib/auth/scope";
import { trialClientCredentials } from "@/lib/mcp/auth";
import { eraOf } from "@/lib/mcp/client";
import { McpError, mcpErrorCode, type McpErrorCode } from "@/lib/mcp/errors";
import { discoverOAuth } from "@/lib/mcp/oauth";
import { connectionFields, parse, secretFor } from "@/lib/mcp/server-input";
import { loadRow, loadVisibleRow, scopedView, serverRows, type ServerRow } from "@/lib/mcp/server-view";
import {
  applyCompany,
  applyInstallation,
  applyPersonal,
  credentialFallbackOf,
  credentialModeOf,
  installableMode,
  instanceTarget,
  mcpClientFor,
  serverRecord,
} from "@/lib/mcp/toolset";
import { mcpCapabilities, setsUpCompany } from "@/lib/mcp/capabilities";
import { authUsesName, installedAuthName } from "@/schemas/mcp";
import { guardedFetch } from "@/lib/mcp/transport";
import { forgetUpstream } from "@/lib/mcp/upstream";
import { rememberInstanceConnection } from "@/lib/mcp/instance-connections";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { requireMcpManager } from "@/lib/mcp/scope";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { mcpCredentialTestSchema, mcpProbeSchema } from "@/schemas/mcp";
import { mcpInstanceTargetSchema } from "@/schemas/mcp-instances";

import type { z } from "zod";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  McpAuth,
  McpCredentialTestResult,
  McpCredentialTestTarget,
  McpInstanceTestResult,
  McpProbeResult,
  McpServerRecord,
} from "@/types/mcp";

const PROBE_TIMEOUT_MS = 20_000;

const REFRESH_INSTALLATION_LIMIT = 25;

type CredentialTestInput = z.infer<typeof mcpCredentialTestSchema>;

type CredentialDraft = NonNullable<Extract<CredentialTestInput, { kind: "personal" }>["draft"]>;

type CheckedRow = { kind: "installation" | "personal"; id: string };

function failedProbe(error: McpErrorCode): McpProbeResult {
  return { connected: false, tools: [], serverName: "", error, transport: null, protocolVersion: "", era: null };
}

function probeCode(err: unknown, record: Pick<McpServerRecord, "authType">): McpErrorCode {
  const code = mcpErrorCode(err);
  if (code !== "MCP_AUTH_FAILED" || record.authType === "oauth" || !(err instanceof McpError)) return code;
  if (err.challenge) return "MCP_OAUTH_SUGGESTED";
  return record.authType === "none" ? "MCP_AUTH_REQUIRED" : code;
}

export async function probe(record: McpServerRecord, auth?: McpAuth): Promise<McpProbeResult> {
  const client = mcpClientFor(record, guardedFetch(record.internal), { timeoutMs: PROBE_TIMEOUT_MS, auth });
  try {
    const serverName = await client.discover();
    const tools = await client.listTools(undefined, (tool, reason) => {
      logger.warn("mcp.tool_rejected", { serverId: record.id, tool, reason });
    });
    const connection = client.connection;
    return {
      connected: true,
      tools,
      serverName,
      error: "",
      transport: connection?.transport ?? null,
      protocolVersion: connection?.protocolVersion ?? "",
      era: eraOf(connection),
    };
  } catch (err) {
    const code = probeCode(err, record);
    logger.warn("mcp.probe_failed", { code, ...(err instanceof McpError ? {} : errorFields(err)) });
    return failedProbe(code);
  } finally {
    await client.close();
  }
}

export async function storeProbe(id: string, result: McpProbeResult): Promise<ServerRow> {
  forgetUpstream(id);
  const updated = await db.orm.public.McpServer.where({ id })
    .select("id")
    .update(
      result.connected
        ? {
            tools: result.tools as unknown as JsonValue,
            refreshedAt: new Date(),
            lastError: "",
            ...(result.transport ? { transport: result.transport, protocolVersion: result.protocolVersion } : {}),
          }
        : { lastError: result.error },
    );
  if (!updated) throw new Error("NOT_FOUND");
  return loadRow(id);
}

export async function probeMcpServer(raw: unknown): Promise<McpProbeResult> {
  await requireMcpManager();
  const input = parse(mcpProbeSchema, raw);
  const verdict = checkServerUrl(input.url, input.internal);
  if (!verdict.ok) return failedProbe(verdict.code);
  const stored = input.id ? await serverRows().where({ id: input.id }).first() : null;

  const sameUrl = stored?.url === input.url;
  const storedSecret = stored?.authType === input.authType ? stored.authSecret : "";
  const authSecret = secretFor(input.authType, { secret: input.secret }, storedSecret);
  const record = serverRecord({
    id: stored?.id ?? "",
    name: stored?.name ?? "",
    url: input.url,
    authType: input.authType,
    authSecret,
    internal: input.internal,
    ...connectionFields(input),
    transport: sameUrl && stored ? stored.transport : "streamable_http",
    protocolVersion: sameUrl && stored ? stored.protocolVersion : "",
  });
  if (record.authType !== "oauth") return probe(record);
  const fetch = guardedFetch(record.internal);
  if (record.oauthGrant === "client_credentials") return probe(record, trialClientCredentials(record, fetch));
  const signedIn = sameUrl && stored?.authType === "oauth" && stored.oauthLogin?.status === "active";
  if (signedIn) return probe(record);
  try {
    await discoverOAuth({ url: record.url, scopes: record.oauthScopes, previousScope: "", offline: true }, fetch);
    return failedProbe("MCP_AUTH_REQUIRED");
  } catch (err) {
    return failedProbe(mcpErrorCode(err));
  }
}

export async function storeTools(id: string, result: McpProbeResult, options: { connection: boolean } = { connection: true }): Promise<void> {
  if (!result.connected) return;
  forgetUpstream(id);
  await db.orm.public.McpServer.where({ id }).updateAndCount({
    tools: result.tools as unknown as JsonValue,
    refreshedAt: new Date(),
    ...(options.connection && result.transport ? { transport: result.transport, protocolVersion: result.protocolVersion } : {}),
  });
}

export function rememberProbedConnection(record: McpServerRecord | null, result: McpProbeResult): void {
  if (!record?.instanceId || !result.connected || !result.transport) return;
  rememberInstanceConnection(record.instanceId, record.url, { transport: result.transport, protocolVersion: result.protocolVersion });
}

export async function recordCheck(target: CheckedRow, result: McpProbeResult): Promise<Date> {
  const checkedAt = new Date();
  const data = { lastError: result.connected ? "" : result.error, checkedAt };
  if (target.kind === "installation") await db.orm.public.McpInstallation.where({ id: target.id }).updateAndCount(data);
  else await db.orm.public.McpUserCredential.where({ id: target.id }).updateAndCount(data);
  return checkedAt;
}

function testResult(kind: McpCredentialTestTarget["kind"], result: McpProbeResult, checkedAt: Date): McpCredentialTestResult {
  return { ...result, target: kind, checkedAt: checkedAt.toISOString() };
}

async function probeStored(
  row: ServerRow,
  target: CheckedRow,
  record: McpServerRecord | null,
  adoptTools = false,
): Promise<McpCredentialTestResult> {
  const result = record ? await probe(record) : failedProbe("MCP_AUTH_REQUIRED");
  const checkedAt = await recordCheck(target, result);
  rememberProbedConnection(record, result);
  if (adoptTools) await storeTools(row.id, result, { connection: !record?.instanceId });
  return testResult(target.kind, result, checkedAt);
}

function installationRecord(row: ServerRow, orgId: string): { id: string; record: McpServerRecord | null } | null {
  const installation = row.installations.find((item) => item.orgId === orgId);
  if (!installation) return null;
  return { id: installation.id, record: applyCompany({ ...row, installations: [installation] }, serverRecord(row)) };
}

function personalRecord(row: ServerRow, userId: string, instanceKey = ""): { id: string; record: McpServerRecord | null } | null {
  const credential = row.userCredentials.find((item) => item.userId === userId && item.instanceKey === instanceKey);
  if (!credential) return null;
  const base = serverRecord(row);
  const instance = instanceKey ? row.installations.find((item) => item.id === instanceKey) : null;
  if (instanceKey && !instance) return { id: credential.id, record: null };
  const target = instance ? instanceTarget(base, instance.id, instance.baseUrl || base.url) : base;
  return { id: credential.id, record: applyPersonal({ ...row, userCredentials: [credential] }, target) };
}

export async function testInstallation(serverId: string, orgId: string): Promise<McpCredentialTestResult | null> {
  const row = await loadRow(serverId);
  if (row.kind !== "remote" || !row.enabled) return null;
  const found = installationRecord(row, orgId);
  if (!found || !row.installations.find((item) => item.id === found.id)?.enabled) return null;
  return probeStored(row, { kind: "installation", id: found.id }, found.record);
}

export async function testPersonalCredential(serverId: string, userId: string, instanceKey = ""): Promise<McpCredentialTestResult | null> {
  const row = await loadRow(serverId);
  if (row.kind !== "remote" || !row.enabled) return null;
  const found = personalRecord(row, userId, instanceKey);
  if (!found || !row.userCredentials.find((item) => item.id === found.id)?.enabled) return null;
  return probeStored(row, { kind: "personal", id: found.id }, found.record);
}

function refreshOrder<T extends { orgId: string | null }>(installations: readonly T[]): T[] {
  return [...installations.filter((item) => !item.orgId), ...installations.filter((item) => item.orgId)];
}

async function refreshedChecks(row: ServerRow, session: AuthenticatedSession): Promise<McpCredentialTestResult[]> {
  const mode = credentialModeOf(row);
  const fallback = credentialFallbackOf(row.credentialFallback);
  const own = mode === "person" ? personalRecord(row, session.user.id) : null;
  if (own) return [await probeStored(row, { kind: "personal", id: own.id }, own.record, true)];
  if (mode === "person" && fallback === "shared") {
    const result = await probe(serverRecord(row));
    await storeTools(row.id, result);
    return [testResult("server", result, new Date())];
  }
  if (!installableMode(mode, fallback)) return [];
  const installations = refreshOrder(row.installations.filter((item) => item.enabled)).slice(0, REFRESH_INSTALLATION_LIMIT);
  const results: McpCredentialTestResult[] = [];
  for (const installation of installations) {
    const record = applyCompany({ ...row, installations: [installation] }, serverRecord(row));
    const adoptTools = !results.some((result) => result.connected);
    results.push(await probeStored(row, { kind: "installation", id: installation.id }, record, adoptTools));
  }
  return results;
}

export async function refreshMcpServer(id: string) {
  const session = await requireMcpManager();
  if (!id) throw new Error("MISSING_ID");
  const row = await loadRow(id);
  if (row.kind !== "remote") return { server: scopedView(row, session), tests: [] };
  if (credentialModeOf(row) === "shared") {
    const result = await probe(serverRecord(row));
    const updated = await storeProbe(id, result);
    await writeAudit({
      actor: session.user.id,
      action: "mcp_server.refresh",
      objectType: "mcp_server",
      objectId: id,
      after: { connected: result.connected, tools: result.tools.length, error: result.error },
    });
    return { server: scopedView(updated, session), tests: [testResult("server", result, new Date())] };
  }
  const tests = await refreshedChecks(row, session);
  const connected = tests.find((test) => test.connected);
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.refresh",
    objectType: "mcp_server",
    objectId: id,
    after: {
      credentialMode: credentialModeOf(row),
      checked: tests.length,
      connected: tests.filter((test) => test.connected).length,
      tools: connected?.tools.length ?? 0,
    },
  });
  return { server: scopedView(await loadRow(id), session), tests };
}

export async function refreshToolsFromInstance(raw: unknown) {
  const session = await requireMcpManager();
  const input = parse(mcpInstanceTargetSchema, raw);
  const row = await loadRow(input.serverId);
  if (row.kind !== "remote") throw new Error("VALIDATION");
  const instance = row.installations.find((item) => item.id === input.instanceId);
  if (!instance) throw new Error("NOT_FOUND");
  if (!instance.enabled || !row.enabled) throw new Error("VALIDATION");
  const installed = applyInstallation(row, serverRecord(row), instance);
  const own = installed ? null : personalRecord(row, session.user.id, instance.id);
  const record = installed ?? own?.record ?? null;
  const result = record ? await probe(record) : failedProbe("MCP_AUTH_REQUIRED");
  const checkedAt = await recordCheck(own ? { kind: "personal", id: own.id } : { kind: "installation", id: instance.id }, result);
  rememberProbedConnection(record, result);
  await storeTools(row.id, result, { connection: false });
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.refresh",
    objectType: "mcp_server",
    objectId: row.id,
    after: { instanceId: instance.id, connected: result.connected, tools: result.tools.length, error: result.error },
  });
  const test: McpInstanceTestResult = { ...result, instanceId: instance.id, checkedAt: checkedAt.toISOString() };
  return { server: scopedView(await loadRow(row.id), session), test };
}

function draftRecord(
  row: ServerRow,
  draft: CredentialDraft,
  stored: { authType: string; authSecret: string } | null,
  baseUrl: string,
): McpServerRecord {
  const authHeader = installedAuthName(draft.authType, authUsesName(draft.authType) ? draft.authHeader : "", row);
  const storedSecret = stored?.authType === draft.authType ? stored.authSecret : "";
  return {
    ...instanceTarget(serverRecord(row), "", baseUrl || row.url),
    authType: draft.authType,
    authHeader,
    authSecret: secretFor(draft.authType, { secret: draft.secret }, storedSecret),
  };
}

async function testDraft(row: ServerRow, kind: McpCredentialTestTarget["kind"], record: McpServerRecord): Promise<McpCredentialTestResult> {
  const verdict = checkServerUrl(record.url, record.internal);
  const result = verdict.ok ? await probe(record) : failedProbe(verdict.code);
  return testResult(kind, result, new Date());
}

async function testServerCredential(serverId: string): Promise<McpCredentialTestResult> {
  await requireMcpManager();
  const row = await loadRow(serverId);
  if (row.kind !== "remote") throw new Error("VALIDATION");
  const result = await probe(serverRecord(row));
  if (credentialModeOf(row) === "shared") await storeProbe(row.id, result);
  return testResult("server", result, new Date());
}

async function testInstallationCredential(
  session: AuthenticatedSession,
  input: Extract<CredentialTestInput, { kind: "installation" }>,
): Promise<McpCredentialTestResult> {
  if (!setsUpCompany(mcpCapabilities(session), input.orgId)) throw new AuthError("FORBIDDEN");
  const row = await loadVisibleRow(input.serverId, input.orgId);
  if (row.kind !== "remote" || !installableMode(credentialModeOf(row), credentialFallbackOf(row.credentialFallback))) {
    throw new Error("VALIDATION");
  }
  const stored = row.installations.find((item) => item.orgId === input.orgId) ?? null;
  if (input.draft) return testDraft(row, "installation", draftRecord(row, input.draft, stored, input.draft.baseUrl || stored?.baseUrl || ""));
  const found = installationRecord(row, input.orgId);
  if (!found) throw new Error("NOT_FOUND");
  return probeStored(row, { kind: "installation", id: found.id }, found.record);
}

async function testPersonal(
  session: AuthenticatedSession,
  input: Extract<CredentialTestInput, { kind: "personal" }>,
): Promise<McpCredentialTestResult> {
  if (!mcpCapabilities(session).useSelf) throw new AuthError("FORBIDDEN");
  const row = await loadVisibleRow(input.serverId, companyOf(session));
  if (row.kind !== "remote" || credentialModeOf(row) !== "person" || !row.enabled) throw new Error("MCP_PERSONAL_NOT_ALLOWED");
  const stored = row.userCredentials.find((item) => item.userId === session.user.id && item.instanceKey === "") ?? null;
  if (input.draft) return testDraft(row, "personal", draftRecord(row, input.draft, stored, ""));
  const found = personalRecord(row, session.user.id);
  if (!found) throw new Error("NOT_FOUND");
  return probeStored(row, { kind: "personal", id: found.id }, found.record);
}

export async function testMcpCredential(raw: unknown): Promise<McpCredentialTestResult> {
  const session = await requireActor();
  const capabilities = mcpCapabilities(session);
  if (!capabilities.managePlatform && !capabilities.useSelf && !capabilities.setupCompany.all && !capabilities.setupCompany.orgIds.length) {
    throw new AuthError("FORBIDDEN");
  }
  const input = parse(mcpCredentialTestSchema, raw);
  if (input.kind === "server") return testServerCredential(input.serverId);
  return input.kind === "installation" ? testInstallationCredential(session, input) : testPersonal(session, input);
}
