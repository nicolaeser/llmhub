import "server-only";
import db from "@/lib/db/prisma";
import type { JsonValue } from "@/lib/db/types";
import { asRecord } from "@/lib/gateway/core";
import { connectionFailureReason } from "@/lib/gateway/errors";
import { elideSafeguards, logPayload } from "@/lib/gateway/request-logs/log-content";
import { servedAffinity } from "@/lib/gateway/routing/deployment-affinity";
import { defaultEntityIds, redactJSON, redactPii } from "@/lib/gateway/safety/pii";
import { piiRestoreSummary, vaultOf } from "@/lib/gateway/safety/pii-vault";
import { requestEnterprise, resolvePii } from "@/lib/settings/enterprise";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { notifyLive } from "@/lib/updates/live-topics";
import { labelRecord, storedLabel } from "@/lib/usage/labels";
import { contentSizeBytes } from "./content-size";
import { storeAttachments } from "./attachment-store";
import { extractAttachments } from "./log-attachments";
import { announceRequestLog, finishRequest } from "./request-activity";
import type { Principal } from "@/types/gateway";
import type { Enterprise } from "@/types/settings";
import type { ContentSkip, RequestLogEntry } from "@/types/logs";

const ERROR_LIMIT = 2_000;
const REQUESTED_MODEL_LIMIT = 200;

export async function contentSkip(principal: Principal, enterprise: Enterprise): Promise<ContentSkip> {
  if (principal.system) return "system";
  if (enterprise.log_content === false) return "gateway";
  if (principal.key && principal.key.log_content === false) return "key";
  if (principal.memberId) {
    const member = await db.orm.public.Member.select("logContent").where({ id: principal.memberId }).first();
    if (member && !member.logContent) return "member";
  }
  if (!principal.userId) return "";
  const user = await db.orm.public.User.select("logContent").where({ id: principal.userId }).first();
  return user && !user.logContent ? "user" : "";
}

function errorText(error: unknown): string {
  if (!error) return "";
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  const cause = connectionFailureReason(error);
  return (cause ? `${text}: ${cause}` : text).slice(0, ERROR_LIMIT);
}

async function captureAttachments(captured: ReturnType<typeof extractAttachments> | null) {
  if (!captured?.files.length) return null;
  try {
    return { ...captured, storedBytes: await storeAttachments(captured.files) };
  } catch (err) {
    logger.warn("logs.attachment_store_failed", errorFields(err));
    return null;
  }
}

export async function writeRequestLog(entry: RequestLogEntry): Promise<void> {
  const [enterprise, pii] = await Promise.all([requestEnterprise(entry.principal), resolvePii(entry.principal)]);
  const trace = entry.principal.trace;
  const piiOn = pii.enabled;
  const entities = pii.entities.length ? pii.entities : defaultEntityIds();
  const piiInput = new Set(trace?.piiInput ?? []);
  const piiOutput = new Set(trace?.piiOutput ?? []);
  const scanned = Boolean(trace?.piiMode);
  const piiRestore = piiRestoreSummary(vaultOf(trace), entry.response);
  let request = elideSafeguards(trace?.request ?? entry.request);
  let response = entry.response;
  let error = errorText(entry.error);
  let tag = entry.tag;
  let sessionId = entry.principal.client?.session ?? "";
  if (piiOn) {
    if (request !== undefined && !scanned) request = redactJSON(request, entities, "", piiInput);
    if (response !== undefined) response = redactJSON(response, entities, "", piiOutput);
    if (error) error = redactPii(error, entities);
    if (tag) tag = redactPii(tag, entities);
    if (sessionId) sessionId = redactPii(sessionId, entities);
  }
  const skip = await contentSkip(entry.principal, enterprise);
  const captured = await captureAttachments(
    skip || enterprise.log_attachments === false ? null : extractAttachments(request, response),
  );
  const stored = skip
    ? null
    : { request: logPayload(captured?.request ?? request), response: logPayload(captured?.response ?? response) };
  const attachments = captured?.files ?? [];
  const content =
    stored && (stored.request || stored.response)
      ? {
          ...(stored.request ? { request: stored.request.value as JsonValue } : {}),
          ...(stored.response ? { response: stored.response.value as JsonValue } : {}),
          truncated: Boolean(stored.request?.truncated || stored.response?.truncated),
          sizeBytes: contentSizeBytes(stored.request?.value, stored.response?.value) + (captured?.storedBytes ?? 0),
        }
      : undefined;
  const streamFlag = asRecord(request)?.stream;
  const affinity = servedAffinity(entry.deployment);
  const dims = {
    keyId: entry.principal.key?.token_id ?? "",
    userId: entry.principal.userId,
    teamId: entry.principal.teamId,
    orgId: entry.principal.orgId,
    projectId: entry.principal.key?.project_id ?? "",
    memberId: entry.principal.memberId,
  };
  const requestedModel = (entry.requestedModel ?? trace?.requestedModel ?? entry.model).trim().slice(0, REQUESTED_MODEL_LIMIT);
  const meta = {
    model: entry.model,
    requestedModel,
    endpoint: trace?.endpoint ?? "",
    deploymentId: entry.deployment?.id ?? "",
    provider: entry.deployment?.kind ?? "",
    upstreamModel: entry.deployment?.model ?? "",
    providerId: entry.deployment?.provider_id ?? "",
    affinity: affinity?.outcome ?? "",
    affinityKey: affinity?.key ?? "",
    stream: entry.stream ?? (streamFlag === true || streamFlag === "true"),
    tag,
    labels: (entry.labels ?? []).map(storedLabel),
    sessionId,
    agent: entry.principal.client?.agent ?? "",
    status: entry.status,
    outcome: entry.outcome,
    error,
    latencyMs: entry.latencyMs,
    promptTokens: entry.promptTokens,
    completionTokens: entry.completionTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheWriteTokens: entry.cacheWriteTokens,
    piiMode: trace?.piiMode ?? "",
    piiInput: [...piiInput],
    piiOutput: [...piiOutput],
    guardInput: [...(trace?.guardInput ?? [])],
    guardOutput: [...(trace?.guardOutput ?? [])],
    contentSkip: skip,
  };
  const log = await db
    .transaction(async (tx) => {
      const created = await tx.orm.public.RequestLog.create({
        ...dims,
        ...meta,
        cost: String(entry.cost),
        ...(piiRestore ? { piiRestore } : {}),
        ...(entry.media ? { media: entry.media as unknown as JsonValue } : {}),
      });
      if (!content) return created;
      const contentRow = await tx.orm.public.RequestLogContent.create({ logId: created.id, ...content });
      if (attachments.length) {
        await tx.orm.public.RequestLogAttachment.createAndCount(
          attachments.map((file) => ({ logId: created.id, contentCreatedAt: contentRow.createdAt, attachmentId: file.id })),
        );
      }
      return created;
    })
    .catch((err: unknown) => {
      finishRequest(trace);
      throw err;
    });
  notifyLive("requests");
  if (!entry.principal.connect) announceRequestLog({ orgId: dims.orgId, userId: dims.userId, keyId: dims.keyId, sessionId }, trace);

  try {
    if (!enterprise.log_archive) return;
    const { archiveLogJson } = await import("@/lib/s3/logs");
    await archiveLogJson("requests", log.id, {
      id: log.id,
      created_at: log.createdAt.toISOString(),
      key_id: dims.keyId,
      user_id: dims.userId,
      team_id: dims.teamId,
      org_id: dims.orgId,
      project_id: dims.projectId,
      member_id: dims.memberId,
      model: meta.model,
      requested_model: meta.requestedModel,
      endpoint: meta.endpoint,
      deployment_id: meta.deploymentId,
      provider: meta.provider,
      upstream_model: meta.upstreamModel,
      provider_id: meta.providerId,
      affinity: meta.affinity,
      affinity_key: meta.affinityKey,
      stream: meta.stream,
      status: meta.status,
      outcome: meta.outcome,
      error: meta.error,
      latency_ms: meta.latencyMs,
      prompt_tokens: meta.promptTokens,
      completion_tokens: meta.completionTokens,
      cache_read_tokens: meta.cacheReadTokens,
      cache_write_tokens: meta.cacheWriteTokens,
      cost: entry.cost,
      ...(entry.media ? { media: entry.media } : {}),
      tag: meta.tag,
      labels: labelRecord(entry.labels ?? []),
      session_id: meta.sessionId,
      agent: meta.agent,
      pii_mode: meta.piiMode,
      pii_input: meta.piiInput,
      pii_output: meta.piiOutput,
      pii_restore: piiRestore,
      guardrail_input: meta.guardInput,
      guardrail_output: meta.guardOutput,
      content_skip: skip,
      ...(stored?.request ? { request: stored.request.value } : {}),
      ...(stored?.response ? { response: stored.response.value } : {}),
    });
  } catch (err) {
    logger.error("request_log.archive_failed", { logId: log.id, ...errorFields(err) });
  }
}
