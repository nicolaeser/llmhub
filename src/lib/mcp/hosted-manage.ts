import "server-only";
import db from "@/lib/db/prisma";
import type { JsonValue } from "@/lib/db/types";
import { writeAudit } from "@/lib/audit";
import { hostedAuth } from "@/lib/mcp/auth";
import { stringify as yamlText } from "yaml";
import { hostedSpec, toolSpecOf } from "@/lib/mcp/hosted";
import { forgetAllHostedSessions } from "@/lib/mcp/hosted-session";
import { exportOpenApi } from "@/lib/mcp/openapi-export";
import { applyVerification, hostedSender, requiredArgs, runVerification } from "@/lib/mcp/hosted-verify";
import { parse } from "@/lib/mcp/server-input";
import { loadRow, scopedView, type ServerRow } from "@/lib/mcp/server-view";
import { requireMcpManager } from "@/lib/mcp/scope";
import { applyInstallation, applyPersonal, credentialModeOf, instanceTarget, serverRecord } from "@/lib/mcp/toolset";
import { guardedFetch } from "@/lib/mcp/transport";
import { forgetUpstream } from "@/lib/mcp/upstream";
import { checkServerUrl } from "@/lib/mcp/url-guard";
import { logger } from "@/lib/logging/logger";
import { MCP_STATIC_AUTH_TYPES } from "@/schemas/mcp";
import {
  VERIFY_MAX_CALLS,
  mcpHostedConnectionSchema,
  mcpHostedToolsSchema,
  mcpVerifySchema,
  type OPENAPI_EXPORT_FORMATS,
} from "@/schemas/mcp-verify";
import type { AuthenticatedSession } from "@/types/auth";
import type { HostedSpec, McpFetch, McpServerRecord } from "@/types/mcp";
import type { McpHostedToolsView, McpVerifyResult, McpVerifySummary } from "@/types/mcp-verify";

type VerifyDeps = { fetchFor?: (internal: boolean) => McpFetch; now?: () => number; at?: () => Date };

function personal(row: ServerRow, userId: string, instanceKey: string, base: McpServerRecord): McpServerRecord | null {
  const credential = row.userCredentials.find((item) => item.userId === userId && item.instanceKey === instanceKey && item.enabled);
  return credential ? applyPersonal({ ...row, userCredentials: [credential] }, base) : null;
}

export function verifyTarget(row: ServerRow, session: Pick<AuthenticatedSession, "user">, instanceId: string | null): McpServerRecord | null {
  const base = serverRecord(row);
  if (instanceId) {
    const instance = row.installations.find((item) => item.id === instanceId);
    if (!instance) throw new Error("NOT_FOUND");
    if (!instance.enabled) throw new Error("VALIDATION");
    return (
      applyInstallation(row, base, instance) ??
      personal(row, session.user.id, instance.id, instanceTarget(base, instance.id, instance.baseUrl || base.url))
    );
  }
  const mode = credentialModeOf(row);
  if (mode === "shared") return base;
  const own = mode === "person" ? personal(row, session.user.id, "", base) : null;
  if (own) return own;
  const platform = row.installations.find((item) => !item.orgId && item.enabled);
  return (platform ? applyInstallation(row, base, platform) : null) ?? base;
}

function summaryOf(run: Awaited<ReturnType<typeof runVerification>>, instanceId: string | null, at: Date): McpVerifySummary {
  const count = (status: string) => run.results.filter((entry) => entry.status === status).length;
  return {
    at: at.toISOString(),
    instanceId,
    calls: run.calls,
    passed: count("passed"),
    failed: count("failed"),
    untested: count("untested"),
    skipped: count("skipped"),
    inferred: run.results.filter((entry) => entry.inferred).length,
    capped: run.capped,
    tools: run.results,
  };
}

export async function verifyHostedServer(raw: unknown, deps: VerifyDeps = {}): Promise<McpVerifyResult> {
  const session = await requireMcpManager();
  const input = parse(mcpVerifySchema, raw);
  const row = await loadRow(input.serverId);
  if (row.kind !== "hosted" || !row.enabled) throw new Error("VALIDATION");
  const record = verifyTarget(row, session, input.instanceId);
  if (!record) throw new Error("MCP_AUTH_REQUIRED");
  const verdict = checkServerUrl(record.url, record.internal);
  if (!verdict.ok) throw new Error(verdict.code);
  const spec = hostedSpec(row.spec);
  const fetchImpl = (deps.fetchFor ?? guardedFetch)(record.internal);
  const send = hostedSender(record.url, record.internal, spec, hostedAuth(record), fetchImpl);
  const started = deps.now?.() ?? Date.now();
  const run = await runVerification(spec.tools, send, { allowReadPosts: input.allowReadPosts, now: deps.now, at: deps.at });
  const at = deps.at?.() ?? new Date();
  if (run.updates.size) {
    const fresh = await db.orm.public.McpServer.where({ id: row.id }).select("spec").first();
    if (!fresh) throw new Error("NOT_FOUND");
    const merged = applyVerification(fresh.spec, run.updates);
    await db.orm.public.McpServer.where({ id: row.id }).updateAndCount({
      spec: merged as unknown as JsonValue,
      tools: hostedSpec(merged).tools.map(toolSpecOf) as unknown as JsonValue,
    });
    forgetUpstream(row.id);
  }
  const summary = summaryOf(run, input.instanceId, at);
  logger.info("mcp.hosted_verified", {
    serverId: row.id,
    instanceId: input.instanceId,
    calls: summary.calls,
    passed: summary.passed,
    failed: summary.failed,
    untested: summary.untested,
    skipped: summary.skipped,
    inferred: summary.inferred,
    capped: summary.capped,
    ms: (deps.now?.() ?? Date.now()) - started,
  });
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.verify",
    objectType: "mcp_server",
    objectId: row.id,
    after: {
      instanceId: input.instanceId,
      allowReadPosts: input.allowReadPosts,
      calls: summary.calls,
      maxCalls: VERIFY_MAX_CALLS,
      passed: summary.passed,
      failed: summary.failed,
      untested: summary.untested,
      skipped: summary.skipped,
      inferred: summary.inferred,
    },
  });
  const updated = await loadRow(row.id);
  return { server: scopedView(updated, session), hosted: hostedToolsView(updated), summary };
}

export async function loadHostedTools(raw: unknown): Promise<McpHostedToolsView> {
  await requireMcpManager();
  const input = parse(mcpHostedToolsSchema, raw);
  const row = await loadRow(input.serverId);
  if (row.kind !== "hosted") throw new Error("VALIDATION");
  return hostedToolsView(row);
}

function hostedToolsView(row: ServerRow): McpHostedToolsView {
  const spec = hostedSpec(row.spec);
  return {
    serverId: row.id,
    baseUrl: row.url,
    headers: spec.headers ?? {},
    session: Boolean(spec.session),
    sessionConfig: spec.session ?? null,
    sessionAllowed: row.authType === "basic",
    tools: spec.tools.map((tool) => ({ ...tool, required: requiredArgs(tool) })),
  };
}

function connectionAudit(spec: Pick<HostedSpec, "headers" | "session">) {
  return {
    headers: Object.keys(spec.headers ?? {}).sort(),
    session: spec.session
      ? { method: spec.session.method, path: spec.session.path, apply: spec.session.apply.map((entry) => `${entry.in}:${entry.name}`) }
      : null,
  };
}

export async function updateHostedConnection(raw: unknown): Promise<McpHostedToolsView> {
  const session = await requireMcpManager();
  const input = parse(mcpHostedConnectionSchema, raw);
  const row = await loadRow(input.serverId);
  if (row.kind !== "hosted") throw new Error("VALIDATION");
  if (input.session && row.authType !== "basic") throw new Error("MCP_SESSION_NEEDS_BASIC");
  const fresh = await db.orm.public.McpServer.where({ id: row.id }).select("spec").first();
  if (!fresh) throw new Error("NOT_FOUND");
  const before = hostedSpec(fresh.spec);
  const stored =
    fresh.spec && typeof fresh.spec === "object" && !Array.isArray(fresh.spec) ? { ...(fresh.spec as Record<string, unknown>) } : {};
  delete stored.headers;
  delete stored.session;
  const next = {
    ...stored,
    ...(Object.keys(input.headers).length ? { headers: input.headers } : {}),
    ...(input.session ? { session: input.session } : {}),
  };
  await db.orm.public.McpServer.where({ id: row.id }).updateAndCount({ spec: next as unknown as JsonValue });
  forgetUpstream(row.id);
  forgetAllHostedSessions();
  await writeAudit({
    actor: session.user.id,
    action: "mcp_server.connection",
    objectType: "mcp_server",
    objectId: row.id,
    before: connectionAudit(before),
    after: connectionAudit(hostedSpec(next)),
  });
  return hostedToolsView(await loadRow(row.id));
}

export type OpenApiExportFormat = (typeof OPENAPI_EXPORT_FORMATS)[number];

export type OpenApiExportFile = { filename: string; contentType: string; text: string };

function fileStem(name: string): string {
  const stem = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return stem || "mcp-server";
}

export async function exportHostedOpenApi(raw: unknown, format: OpenApiExportFormat): Promise<OpenApiExportFile> {
  await requireMcpManager();
  const input = parse(mcpHostedToolsSchema, raw);
  const row = await loadRow(input.serverId);
  if (row.kind !== "hosted") throw new Error("VALIDATION");
  const authType = MCP_STATIC_AUTH_TYPES.find((type) => type === row.authType) ?? "none";
  const document = exportOpenApi(
    { name: row.name, description: row.description, baseUrl: row.url, authType, authHeader: row.authHeader },
    hostedSpec(row.spec),
  );
  const stem = fileStem(row.name);
  return format === "yaml"
    ? { filename: `${stem}.openapi.yaml`, contentType: "application/yaml; charset=utf-8", text: yamlText(document) }
    : { filename: `${stem}.openapi.json`, contentType: "application/json; charset=utf-8", text: `${JSON.stringify(document, null, 2)}\n` };
}

export function openApiFileResponse(file: OpenApiExportFile): Response {
  return new Response(file.text, {
    headers: {
      "content-type": file.contentType,
      "content-disposition": `attachment; filename="${file.filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
