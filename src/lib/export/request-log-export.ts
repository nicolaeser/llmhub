import "server-only";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { writeAudit } from "@/lib/audit";
import { parseHit } from "@/lib/gateway/safety/guardrails";
import { piiPlaceholderGroups } from "@/lib/gateway/safety/pii";
import { findRequestLogDetail } from "@/lib/gateway/request-logs/request-log-detail";
import { requestStatusTone } from "@/lib/gateway/request-logs/request-status";
import { fileResponse } from "@/lib/export/csv";
import { ApiProblem } from "@/lib/http/problem";
import { requestLogMarkdown } from "@/lib/export/request-log-markdown";
import { exportIdentity } from "@/lib/export/identity";
import { requestLogPdf } from "@/lib/export/request-log-pdf";
import { labelText } from "@/lib/usage/labels";
import type { AuthenticatedSession } from "@/types/auth";
import type { DisplayContext } from "@/types/i18n";
import type {
  RequestLogDetail,
  RequestLogDocument,
  RequestLogDocumentEntry,
  RequestLogExportFormat,
  TranscriptEntry,
} from "@/types/logs";

const FORMATS: readonly RequestLogExportFormat[] = ["pdf", "md", "json"];

export const isRequestLogExportFormat = (value: string): value is RequestLogExportFormat =>
  FORMATS.includes(value as RequestLogExportFormat);

const pretty = (value: unknown) => (value === null || value === undefined ? "" : JSON.stringify(value, null, 2));

export async function requestLogDocument(detail: RequestLogDetail, display: DisplayContext): Promise<RequestLogDocument> {
  const [t, tDetail, tPii, tCommon] = await Promise.all(
    ["Logs", "Logs.detail", "Guardrails", "Common"].map((namespace) => display.translator(namespace)),
  );
  const { format } = display;
  const none = tCommon("none");
  const label = (name: string, id: string) => name || id || none;
  const entities = (ids: string[]) =>
    ids.length
      ? format.list(
          ids.map((id) => tPii("entityLabel", { id })),
          "enumeration",
        )
      : none;
  const hitLabel = (hit: string) => {
    const { kind, value } = parseHit(hit);
    const name =
      kind === "injection"
        ? tPii("injection.check", { check: value })
        : kind === "secret"
          ? tPii("entityLabel", { id: value })
          : value;
    return tPii("hitLabel", { kind, label: name });
  };
  const hits = (list: string[]) => (list.length ? format.list(list.map(hitLabel), "enumeration") : none);
  const restore = detail.piiRestore;
  const restoreSites = restore ? (["text", "tools"] as const).filter((site) => restore[site].length) : [];
  const restoreFields = restore
    ? [
        {
          label: tDetail("placeholders"),
          value: format.list(
            piiPlaceholderGroups(restore.placeholders).map((group) =>
              tDetail("placeholderLine", {
                label: tPii("entityLabel", { id: group.entity }),
                count: group.tokens.length,
                tokens: group.tokens.join(" "),
              }),
            ),
            "enumeration",
          ),
        },
        {
          label: tDetail("restored"),
          value: restoreSites.length
            ? format.list(
                restoreSites.map((site) => tDetail("restoredLine", { site, tokens: restore[site].join(" ") })),
                "enumeration",
              )
            : tDetail("restoredState", { state: "unused" }),
        },
      ]
    : [];
  const entry = (item: TranscriptEntry): RequestLogDocumentEntry => ({
    role: tDetail("role", { role: item.role }),
    assistant: item.role === "assistant",
    heading:
      item.kind === "tool_call"
        ? tDetail("toolCall", { name: item.name || "" })
        : item.kind === "tool_result"
          ? tDetail("toolResult")
          : item.kind === "reasoning"
            ? tDetail("reasoning")
            : "",
    kind: item.kind,
    text: item.kind === "media" ? tDetail("media", { media: item.text }) : item.text,
  });
  const content = detail.content;
  const status = t("statusOutcome", { status: detail.status, outcome: detail.outcome });
  const identity = exportIdentity();

  return {
    brand: tCommon("appName"),
    instance: identity.instance,
    edition: identity.edition,
    title: tDetail("title"),
    subtitle: tDetail("subtitle", {
      model: detail.model,
      time: format.dateTime(new Date(detail.createdAt), "zoned"),
    }),
    status,
    statusTone: requestStatusTone(detail.status),
    generated: tDetail("generated", { at: display.now }),
    error: detail.error ? { label: tDetail("error"), text: detail.error } : null,
    fields: [
      { label: tDetail("requestId"), value: detail.id, mono: true },
      ...(detail.requestedModel && detail.requestedModel !== detail.model
        ? [{ label: tDetail("requestedModel"), value: detail.requestedModel, mono: true }]
        : []),
      { label: t("columns.endpoint"), value: detail.endpoint || none, mono: Boolean(detail.endpoint) },
      { label: t("columns.status"), value: status },
      {
        label: tDetail("upstream"),
        value: detail.upstreamModel
          ? tDetail("upstreamValue", { provider: detail.provider, model: detail.upstreamModel })
          : none,
      },
      { label: tDetail("stream"), value: tDetail("yesNo", { value: String(detail.stream) }) },
      { label: tDetail("tag"), value: detail.tag || none },
      { label: t("labels.title"), value: detail.labels.length ? labelText(detail.labels) : none },
      { label: tDetail("session"), value: detail.sessionId || none, mono: Boolean(detail.sessionId) },
      { label: tDetail("agent"), value: detail.agent ? t("agent", { agent: detail.agent }) : none },
      { label: tDetail("key"), value: label(detail.keyLabel, detail.keyId) },
      { label: tDetail("user"), value: label(detail.userLabel, detail.userId) },
      { label: tDetail("member"), value: label(detail.memberLabel, detail.memberId) },
      { label: t("columns.org"), value: label(detail.orgLabel, detail.orgId) },
      { label: tDetail("team"), value: label(detail.teamLabel, detail.teamId) },
      { label: t("columns.project"), value: label(detail.projectLabel, detail.projectId) },
      { label: t("columns.latency"), value: t("latencyMs", { value: detail.latencyMs }) },
      {
        label: t("columns.tokens"),
        value: t("tokenSplit", { prompt: detail.promptTokens, completion: detail.completionTokens }),
      },
      {
        label: tDetail("cache"),
        value: tDetail("cacheValue", { read: detail.cacheReadTokens, written: detail.cacheWriteTokens }),
      },
      { label: t("columns.cost"), value: format.number(detail.cost, "money") },
    ],
    privacy: {
      heading: tDetail("privacy"),
      fields: [
        { label: tDetail("piiFilter"), value: tDetail("piiMode", { mode: detail.piiMode || "none" }) },
        { label: tDetail("piiPrompt"), value: entities(detail.piiInput) },
        { label: tDetail("piiResponse"), value: entities(detail.piiOutput) },
        { label: tDetail("guardPrompt"), value: hits(detail.guardInput) },
        { label: tDetail("guardResponse"), value: hits(detail.guardOutput) },
        ...restoreFields,
      ],
      note: detail.piiMode ? tDetail("piiStored", { mode: detail.piiMode }) : "",
    },
    content: {
      heading: tDetail("content"),
      notice: content
        ? ""
        : !detail.canViewContent && detail.hasContent
          ? tDetail("noPermission")
          : tDetail("contentMissing", { reason: detail.contentSkip || "none" }),
      truncated: content?.truncated ? tDetail("truncated") : "",
      conversation: tDetail("conversation"),
      empty: tDetail("noText"),
      input: content?.input.map(entry) ?? [],
      output: content?.output.map(entry) ?? [],
      payloads: [
        { heading: tDetail("requestJson"), json: pretty(content?.request) },
        { heading: tDetail("responseJson"), json: pretty(content?.response) },
      ],
      noJson: tDetail("noJson"),
    },
    piiLabel: (entity) => tPii("entityLabel", { id: entity }),
    pageLabel: (page, total) => tDetail("page", { page, total }),
  };
}

export async function exportRequestLog(
  session: AuthenticatedSession,
  id: string,
  format: RequestLogExportFormat,
  display: () => Promise<DisplayContext>,
): Promise<Response> {
  if (!hasPerm(session.permissions, PERMISSIONS.SPEND_READ)) throw new ApiProblem("FORBIDDEN");
  const detail = await findRequestLogDetail(session, id);
  if (!detail) throw new ApiProblem("NOT_FOUND");
  if (detail.content) {
    await writeAudit({
      actor: session.user.id,
      action: "log.content_export",
      objectType: "request_log",
      objectId: detail.id,
      after: { format },
    });
  }

  const filename = `llmhub-request-${detail.id.replace(/[^\w-]/g, "")}`;
  if (format === "json") {
    return fileResponse(`${JSON.stringify(detail, null, 2)}\n`, `${filename}.json`, "application/json; charset=utf-8");
  }
  const doc = await requestLogDocument(detail, await display());
  if (format === "md") {
    return fileResponse(requestLogMarkdown(doc), `${filename}.md`, "text/markdown; charset=utf-8");
  }
  return fileResponse(Buffer.from(requestLogPdf(doc)), `${filename}.pdf`, "application/pdf");
}
