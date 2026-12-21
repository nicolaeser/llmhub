import "server-only";

import type { Condition } from "@/lib/db/types";
import db from "@/lib/db/prisma";
import { labelRecord, labelsOf } from "@/lib/usage/labels";
import { textList } from "@/lib/utils/lists";
import { parseJsonOrNull } from "@/lib/utils/json";
import type { Row } from "@/lib/db/types";
import type { ArchiveDataset, ArchiveDayRange, ArchiveReadOptions, ArchiveRecord, ArchiveSource } from "@/types/archive";

const PAGE_SIZE = 1_000;
const CONTENT_PAGE_SIZE = 200;

type Cursor = { at: Date; id: string };

type TimeField = { gte(value: Date): Condition; gt(value: Date): Condition; lt(value: Date): Condition; eq(value: Date): Condition };
type IdField = { gt(value: string): Condition };
type Logic = { and(...conditions: Condition[]): Condition; or(...conditions: Condition[]): Condition };

function span(fns: Logic, at: TimeField, range: ArchiveDayRange) {
  return fns.and(at.gte(range.from), at.lt(range.to));
}

function page(fns: Logic, at: TimeField, id: IdField, range: ArchiveDayRange, after: Cursor | null) {
  return after ? fns.and(span(fns, at, range), fns.or(at.gt(after.at), fns.and(at.eq(after.at), id.gt(after.id)))) : span(fns, at, range);
}

function decimalText(value: string): string {
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function jsonOrText(value: string): unknown {
  if (!value) return null;
  return parseJsonOrNull(value) ?? value;
}

async function* keyset<T extends { id: string }>(
  read: (after: Cursor | null, take: number) => Promise<T[]>,
  at: (row: T) => Date,
  take: number,
  onPage?: () => Promise<void>,
): AsyncGenerator<T[]> {
  let after: Cursor | null = null;
  for (;;) {
    const rows = await read(after, take);
    if (rows.length) yield rows;
    if (rows.length < take) return;
    const last = rows[rows.length - 1];
    after = { at: at(last), id: last.id };
    await onPage?.();
  }
}

type RequestRow = Row<"RequestLog">;
type ContentRow = Pick<Row<"RequestLogContent">, "logId" | "request" | "response" | "truncated">;

export function requestRecord(row: RequestRow, content: ContentRow | undefined): ArchiveRecord {
  return {
    id: row.id,
    created_at: row.createdAt.toISOString(),
    key_id: row.keyId,
    user_id: row.userId,
    member_id: row.memberId,
    team_id: row.teamId,
    org_id: row.orgId,
    project_id: row.projectId,
    model: row.model,
    requested_model: row.requestedModel,
    endpoint: row.endpoint,
    deployment_id: row.deploymentId,
    provider: row.provider,
    provider_id: row.providerId,
    upstream_model: row.upstreamModel,
    stream: row.stream,
    status: row.status,
    outcome: row.outcome,
    error: row.error,
    latency_ms: row.latencyMs,
    prompt_tokens: row.promptTokens,
    completion_tokens: row.completionTokens,
    cache_read_tokens: row.cacheReadTokens,
    cache_write_tokens: row.cacheWriteTokens,
    cost: decimalText(row.cost),
    tag: row.tag,
    labels: labelRecord(labelsOf(textList(row.labels))),
    session_id: row.sessionId,
    agent: row.agent,
    pii_mode: row.piiMode,
    pii_input: textList(row.piiInput),
    pii_output: textList(row.piiOutput),
    pii_restore: row.piiRestore ?? null,
    guardrail_input: textList(row.guardInput),
    guardrail_output: textList(row.guardOutput),
    content_skip: row.contentSkip,
    ...(content ? { request: content.request ?? null, response: content.response ?? null, content_truncated: content.truncated } : {}),
  };
}

const requests: ArchiveSource = {
  dataset: "requests",
  oldest: async () =>
    (
      await db.orm.public.RequestLog.orderBy((row) => row.createdAt.asc())
        .select("createdAt")
        .first()
    )?.createdAt ?? null,
  count: async (range) =>
    (
      await db.orm.public.RequestLog.where((row, { fns }) => span(fns, row.createdAt, range)).aggregate((aggregate) => ({
        rows: aggregate.count(),
      }))
    ).rows,
  async *records(range: ArchiveDayRange, options: ArchiveReadOptions) {
    const take = options.pageSize ?? (options.includeContent ? CONTENT_PAGE_SIZE : PAGE_SIZE);
    const pages = keyset(
      (after, size) =>
        db.orm.public.RequestLog.where((row, { fns }) => page(fns, row.createdAt, row.id, range, after))
          .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
          .limit(size)
          .all()
          .toArray(),
      (row) => row.createdAt,
      take,
      options.onPage,
    );
    for await (const rows of pages) {
      const contents = options.includeContent
        ? await db.orm.public.RequestLogContent.where((content) => content.logId.in(rows.map((row) => row.id)))
            .select("logId", "request", "response", "truncated")
            .all()
        : [];
      const byLog = new Map(contents.map((content) => [content.logId, content]));
      for (const row of rows) yield requestRecord(row, byLog.get(row.id));
    }
  },
};

const audit: ArchiveSource = {
  dataset: "audit",
  oldest: async () =>
    (
      await db.orm.public.GatewayAuditLog.orderBy((row) => row.createdAt.asc())
        .select("createdAt")
        .first()
    )?.createdAt ?? null,
  count: async (range) =>
    (
      await db.orm.public.GatewayAuditLog.where((row, { fns }) => span(fns, row.createdAt, range)).aggregate((aggregate) => ({
        rows: aggregate.count(),
      }))
    ).rows,
  async *records(range: ArchiveDayRange, options: ArchiveReadOptions) {
    const pages = keyset(
      (after, size) =>
        db.orm.public.GatewayAuditLog.where((row, { fns }) => page(fns, row.createdAt, row.id, range, after))
          .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
          .limit(size)
          .all()
          .toArray(),
      (row) => row.createdAt,
      options.pageSize ?? PAGE_SIZE,
      options.onPage,
    );
    for await (const rows of pages) {
      for (const row of rows) {
        yield {
          id: row.id,
          created_at: row.createdAt.toISOString(),
          actor: row.actor,
          action: row.action,
          object_type: row.objectType,
          object_id: row.objectId,
          before: jsonOrText(row.beforeJson),
          after: jsonOrText(row.afterJson),
        };
      }
    }
  },
};

const security: ArchiveSource = {
  dataset: "security",
  oldest: async () =>
    (
      await db.orm.public.UserSecurityEvent.orderBy((row) => row.createdAt.asc())
        .select("createdAt")
        .first()
    )?.createdAt ?? null,
  count: async (range) =>
    (
      await db.orm.public.UserSecurityEvent.where((row, { fns }) => span(fns, row.createdAt, range)).aggregate((aggregate) => ({
        rows: aggregate.count(),
      }))
    ).rows,
  async *records(range: ArchiveDayRange, options: ArchiveReadOptions) {
    const pages = keyset(
      (after, size) =>
        db.orm.public.UserSecurityEvent.where((row, { fns }) => page(fns, row.createdAt, row.id, range, after))
          .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
          .limit(size)
          .all()
          .toArray(),
      (row) => row.createdAt,
      options.pageSize ?? PAGE_SIZE,
      options.onPage,
    );
    for await (const rows of pages) {
      for (const row of rows) {
        yield {
          id: row.id,
          created_at: row.createdAt.toISOString(),
          user_id: row.userId,
          actor: row.actor,
          action: row.action,
          ip_address: row.ipAddress,
        };
      }
    }
  },
};

const tools: ArchiveSource = {
  dataset: "tools",
  oldest: async () =>
    (
      await db.orm.public.ToolExecution.orderBy((row) => row.startedAt.asc())
        .select("startedAt")
        .first()
    )?.startedAt ?? null,
  count: async (range) =>
    (
      await db.orm.public.ToolExecution.where((row, { fns }) => span(fns, row.startedAt, range)).aggregate((aggregate) => ({
        rows: aggregate.count(),
      }))
    ).rows,
  async *records(range: ArchiveDayRange, options: ArchiveReadOptions) {
    const pages = keyset(
      (after, size) =>
        db.orm.public.ToolExecution.where((row, { fns }) => page(fns, row.startedAt, row.id, range, after))
          .orderBy([(row) => row.startedAt.asc(), (row) => row.id.asc()])
          .limit(size)
          .all()
          .toArray(),
      (row) => row.startedAt,
      options.pageSize ?? PAGE_SIZE,
      options.onPage,
    );
    for await (const rows of pages) {
      for (const row of rows) {
        yield {
          id: row.id,
          started_at: row.startedAt.toISOString(),
          finished_at: iso(row.finishedAt),
          org_id: row.orgId,
          tool_id: row.toolId,
          tool_version: row.toolVersion,
          agent_id: row.agentId,
          connection_id: row.connectionId,
          actor: row.actor,
          correlation_id: row.correlationId,
          decision: row.decision,
          policy_version: row.policyVersion,
          status: row.status,
          operation: row.operation,
          duration_ms: row.durationMs,
          error: row.error,
          summary: row.summary,
        };
      }
    }
  },
};

export const ARCHIVE_SOURCES: Record<ArchiveDataset, ArchiveSource> = { requests, audit, security, tools };
