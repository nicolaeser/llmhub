import "server-only";

import db from "@/lib/db/prisma";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { spendScope } from "@/lib/auth/scope";
import { systemFeatureOf } from "@/lib/gateway/access/system-callers";
import { asRecord, asStringArray } from "@/lib/gateway/core";
import { requestTranscript, responseTranscript } from "@/lib/gateway/request-logs/log-content";
import { replayDraft } from "@/lib/gateway/request-logs/log-replay";
import { money } from "@/lib/utils/money";
import { labelsOf } from "@/lib/usage/labels";
import type { Row } from "@/lib/db/types";
import type { AuthenticatedSession } from "@/types/auth";
import type { PiiRestoreSummary, RequestLogDetail, RequestLogRow } from "@/types/logs";

const PLACEHOLDER_TOKEN = /^\[[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_\d+\]$/;

function placeholderList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && PLACEHOLDER_TOKEN.test(item));
}

export function piiRestoreOf(raw: unknown): PiiRestoreSummary | null {
  const record = asRecord(raw);
  if (!record) return null;
  const placeholders = placeholderList(record.placeholders);
  if (!placeholders.length) return null;
  return { placeholders, text: placeholderList(record.text), tools: placeholderList(record.tools) };
}

export async function requestLogLabels(rows: { keyId: string; userId: string; memberId: string }[]) {
  const keyIds = [...new Set(rows.map((row) => row.keyId).filter(Boolean))];
  const userIds = [...new Set(rows.map((row) => row.userId).filter(Boolean))];
  const memberIds = [...new Set(rows.map((row) => row.memberId).filter(Boolean))];
  const [keys, users, members] = await Promise.all([
    keyIds.length
      ? db.orm.public.VirtualKey.select("id", "keyAlias", "prefix")
          .where((key) => key.id.in(keyIds))
          .all()
      : [],
    userIds.length
      ? db.orm.public.User.select("id", "username")
          .where((user) => user.id.in(userIds))
          .all()
      : [],
    memberIds.length
      ? db.orm.public.Member.select("id", "name")
          .where((member) => member.id.in(memberIds))
          .all()
      : [],
  ]);
  return {
    keys: new Map(keys.map((key) => [key.id, key.keyAlias || key.prefix])),
    users: new Map(users.map((user) => [user.id, user.username])),
    members: new Map(members.map((member) => [member.id, member.name])),
  };
}

export function requestLogRow(
  row: Row<"RequestLog"> & { contents: { logId: string }[] },
  names: Awaited<ReturnType<typeof requestLogLabels>>,
): RequestLogRow {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    model: row.model,
    requestedModel: row.requestedModel,
    endpoint: row.endpoint,
    stream: row.stream,
    status: row.status,
    outcome: row.outcome,
    latencyMs: row.latencyMs,
    keyId: row.keyId,
    keyLabel: names.keys.get(row.keyId) ?? "",
    userId: row.userId,
    userLabel: names.users.get(row.userId) ?? "",
    memberId: row.memberId,
    memberLabel: names.members.get(row.memberId) ?? "",
    teamId: row.teamId,
    orgId: row.orgId,
    projectId: row.projectId,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    cost: money(row.cost),
    piiMode: row.piiMode,
    piiInput: asStringArray(row.piiInput),
    piiOutput: asStringArray(row.piiOutput),
    guardInput: asStringArray(row.guardInput),
    guardOutput: asStringArray(row.guardOutput),
    labels: labelsOf(asStringArray(row.labels)),
    hasContent: row.contents.length > 0,
    contentSkip: row.contentSkip,
    system: systemFeatureOf(row),
    sessionId: row.sessionId,
    agent: row.agent,
  };
}

export async function findRequestLogDetail(session: AuthenticatedSession, id: string): Promise<RequestLogDetail | null> {
  const canViewContent = hasPerm(session.permissions, PERMISSIONS.LOGS_CONTENT);
  const scope = spendScope(session);
  const row = await db.orm.public.RequestLog.include("contents", (contents) => contents.select("logId").limit(1))
    .where({ id, orgId: scope.orgId, userId: scope.userId })
    .first();
  if (!row) return null;
  const [names, team, org, project, content] = await Promise.all([
    requestLogLabels([row]),
    row.teamId ? db.orm.public.Team.select("alias").where({ id: row.teamId }).first() : null,
    row.orgId ? db.orm.public.Organization.select("alias").where({ id: row.orgId }).first() : null,
    row.projectId ? db.orm.public.Project.select("alias").where({ id: row.projectId }).first() : null,
    canViewContent && row.contents.length ? db.orm.public.RequestLogContent.where({ logId: row.id }).first() : null,
  ]);
  return {
    ...requestLogRow(row, names),
    teamLabel: team?.alias ?? "",
    orgLabel: org?.alias ?? "",
    projectLabel: project?.alias ?? "",
    deploymentId: row.deploymentId,
    provider: row.provider,
    upstreamModel: row.upstreamModel,
    affinity: row.affinity,
    affinityKey: row.affinityKey,
    tag: row.tag,
    error: row.error,
    piiRestore: piiRestoreOf(row.piiRestore),
    canViewContent,
    replayable: Boolean(content && hasPerm(session.permissions, PERMISSIONS.PLAYGROUND_USE) && replayDraft(row.endpoint, content.request)),
    content: content
      ? {
          request: content.request,
          response: content.response,
          truncated: content.truncated,
          input: requestTranscript(content.request),
          output: responseTranscript(content.response),
        }
      : null,
  };
}
