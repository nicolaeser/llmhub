import "server-only";
import db from "@/lib/db/prisma";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf, seesAllSpend, spendScope } from "@/lib/auth/scope";
import { writeAudit } from "@/lib/audit";
import { asStringArray } from "@/lib/gateway/core";
import { parseLogFilters } from "@/lib/gateway/request-logs/request-log-query";
import { auditLogWhere, requestLogWhere, spendEventWhere } from "@/lib/gateway/request-logs/request-log-where";
import { readAttachment } from "@/lib/gateway/request-logs/attachment-store";
import { attachmentHeaders } from "@/lib/gateway/request-logs/log-attachments";
import { listSessions, SESSION_EXPORT_LIMIT } from "@/lib/gateway/request-logs/sessions";
import { fileResponse, toCsv, toJsonl } from "@/lib/export/csv";
import { ApiProblem } from "@/lib/http/problem";
import { labelRecord, labelsOf, labelText } from "@/lib/usage/labels";
import type { AuthenticatedSession } from "@/types/auth";

const KINDS = new Set(["requests", "sessions", "spend", "audit"]);
const FORMATS = new Set(["csv", "jsonl"]);
const ROW_LIMIT = 5000;
const CONTENT_ROW_LIMIT = 1000;

function decimalText(value: string): string {
  return value.includes(".") ? value.replace(/\.?0+$/, "") : value;
}

export async function exportLogs(
  session: AuthenticatedSession,
  params: Record<string, string | undefined>,
): Promise<Response> {
  if (!hasPerm(session.permissions, PERMISSIONS.SPEND_READ)) throw new ApiProblem("FORBIDDEN");
  const kind = params.kind ?? "requests";
  const format = params.format ?? "jsonl";
  if (!KINDS.has(kind) || !FORMATS.has(format)) {
    throw new ApiProblem(
      "INVALID_PARAMETER",
      "kind must be requests, sessions, spend, or audit and format must be csv or jsonl",
    );
  }

  const scope = spendScope(session);
  const filters = parseLogFilters(params);
  const withContent =
    kind === "requests" && format === "jsonl" && hasPerm(session.permissions, PERMISSIONS.LOGS_CONTENT);

  let rows: Record<string, unknown>[];
  if (kind === "requests") {
    const logs = db.orm.public.RequestLog.where(requestLogWhere(filters, scope))
      .orderBy((log) => log.createdAt.desc())
      .limit(withContent ? CONTENT_ROW_LIMIT : ROW_LIMIT);
    const data = withContent
      ? await logs.include("contents", (contents) => contents.limit(1)).all()
      : (await logs.all()).map((log) => ({ ...log, contents: [] }));
    rows = data.map((r) => ({
      id: r.id,
      created_at: r.createdAt.toISOString(),
      model: r.model,
      requested_model: r.requestedModel,
      endpoint: r.endpoint,
      stream: r.stream,
      status: r.status,
      outcome: r.outcome,
      error: r.error,
      latency_ms: r.latencyMs,
      key_id: r.keyId,
      user_id: r.userId,
      member_id: r.memberId,
      team_id: r.teamId,
      org_id: r.orgId,
      project_id: r.projectId,
      deployment_id: r.deploymentId,
      provider: r.provider,
      provider_id: r.providerId,
      upstream_model: r.upstreamModel,
      tag: r.tag,
      labels: format === "csv" ? labelText(labelsOf(asStringArray(r.labels))) : labelRecord(labelsOf(asStringArray(r.labels))),
      session_id: r.sessionId,
      agent: r.agent,
      prompt_tokens: r.promptTokens,
      completion_tokens: r.completionTokens,
      cache_read_tokens: r.cacheReadTokens,
      cache_write_tokens: r.cacheWriteTokens,
      cost: decimalText(r.cost),
      pii_mode: r.piiMode,
      pii_input: format === "csv" ? asStringArray(r.piiInput).join(" ") : asStringArray(r.piiInput),
      pii_output: format === "csv" ? asStringArray(r.piiOutput).join(" ") : asStringArray(r.piiOutput),
      guardrail_input: format === "csv" ? asStringArray(r.guardInput).join("; ") : asStringArray(r.guardInput),
      guardrail_output: format === "csv" ? asStringArray(r.guardOutput).join("; ") : asStringArray(r.guardOutput),
      content_skip: r.contentSkip,
      ...(r.contents?.[0]
        ? {
            request: r.contents[0].request,
            response: r.contents[0].response,
            content_truncated: r.contents[0].truncated,
          }
        : {}),
    }));
    if (withContent) {
      await writeAudit({
        actor: session.user.id,
        action: "log.content_export",
        objectType: "request_log",
        objectId: "export",
        after: { filters, rows: rows.length },
      });
    }
  } else if (kind === "sessions") {
    const data = await listSessions(scope, filters, 0, SESSION_EXPORT_LIMIT);
    rows = data.map((r) => ({
      session_id: r.sessionId,
      key_id: r.keyId,
      user_id: r.userId,
      member_id: r.memberId,
      agent: r.agent,
      started_at: r.startedAt,
      last_at: r.lastAt,
      duration_ms: r.durationMs,
      requests: r.requests,
      errors: r.errors,
      prompt_tokens: r.promptTokens,
      completion_tokens: r.completionTokens,
      cache_read_tokens: r.cacheReadTokens,
      cache_write_tokens: r.cacheWriteTokens,
      cost: r.cost,
      models: format === "csv" ? r.models.map((model) => model.model).join(" ") : r.models,
      accounts: r.accounts,
      account_switches: r.accountSwitches,
    }));
  } else if (kind === "spend") {
    const data = await db.orm.public.SpendEvent.where(spendEventWhere(filters, scope))
      .orderBy((event) => event.createdAt.desc())
      .limit(ROW_LIMIT)
      .all();
    rows = data.map((r) => ({
      id: r.id,
      created_at: r.createdAt.toISOString(),
      model: r.model,
      spend: decimalText(r.cost),
      prompt_tokens: r.promptTokens,
      completion_tokens: r.completionTokens,
      key_id: r.keyId,
      user_id: r.userId,
      member_id: r.memberId,
      team_id: r.teamId,
      org_id: r.orgId,
      project_id: r.projectId,
      deployment: r.deployment,
      tag: r.tag,
    }));
  } else {
    if (!seesAllSpend(session) || companyOf(session)) {
      throw new ApiProblem("FORBIDDEN");
    }
    const data = await db.orm.public.GatewayAuditLog.where(
      auditLogWhere(filters, hasPerm(session.permissions, PERMISSIONS.PROVIDERS_READ)),
    )
      .orderBy((audit) => audit.createdAt.desc())
      .limit(ROW_LIMIT)
      .all();
    rows = data.map((r) => ({
      id: r.id,
      created_at: r.createdAt.toISOString(),
      actor: r.actor,
      action: r.action,
      object_type: r.objectType,
      object_id: r.objectId,
      before: r.beforeJson,
      after: r.afterJson,
    }));
  }

  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "csv") {
    return fileResponse(toCsv(rows), `llmhub-${kind}-${stamp}.csv`, "text/csv; charset=utf-8");
  }
  return fileResponse(toJsonl(rows), `llmhub-${kind}-${stamp}.jsonl`, "application/x-ndjson; charset=utf-8");
}

export async function downloadAttachment(session: AuthenticatedSession, sha256: string): Promise<Response> {
  if (
    !hasPerm(session.permissions, PERMISSIONS.SPEND_READ) ||
    !hasPerm(session.permissions, PERMISSIONS.LOGS_CONTENT)
  ) {
    throw new ApiProblem("FORBIDDEN");
  }
  const found = await readAttachment(spendScope(session), sha256);
  if (!found) throw new ApiProblem("NOT_FOUND");
  return new Response(new Uint8Array(found.payload), { headers: attachmentHeaders(sha256, found.contentType) });
}
