import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { jobsEnabled } from "@/lib/jobs/connection";
import { enqueueWebhook } from "@/lib/jobs/queues";
import { isRouterError, withProviderReason } from "@/lib/gateway/core";
import {
  ALERT_MAIL_COOLDOWN_MS,
  alertMailRecipients,
  claimCooldown,
  PII_ALERT_COOLDOWN_MS,
} from "@/lib/alerts/rules";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { getEnterprise } from "@/lib/settings/enterprise";
import { writeAudit } from "@/lib/audit";
import { alertMail, webhookBody } from "@/lib/alerts/format";
import { env } from "@/lib/env";
import { mailEnabled, mailErrorCode, sendMail } from "@/lib/mail/send";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { publishNotifications } from "@/lib/notifications/publish";
import type { Principal } from "@/types/gateway";
import type { NotificationDraft } from "@/types/notifications";
import type { AlertEmails, AlertPayload, WebhookEvent } from "@/types/alerts";
import type { WebhookJobData } from "@/types/jobs";

export function webhookHeaders(
  secret: string,
  body: string,
  timestamp = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!secret) return headers;
  const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  headers["X-LLMHub-Timestamp"] = String(timestamp);
  headers["X-LLMHub-Signature"] = `sha256=${signature}`;
  return headers;
}

export async function deliverWebhook(data: WebhookJobData, attempts = 1): Promise<void> {
  const hook = (await getEnterprise()).alert_webhooks?.find((h) => h.id === data.webhookId);
  if (!hook?.events.includes(data.event)) return;
  const body = webhookBody(hook.format, {
    id: data.id,
    event: data.event,
    message: data.message,
    ts: new Date().toISOString(),
  });
  try {
    const res = await fetch(hook.url, {
      method: "POST",
      headers: webhookHeaders(hook.secret.trim(), body),
      body,
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await writeAudit({
      actor: "worker",
      action: "alert_delivered",
      objectType: "alert",
      objectId: data.id,
      after: { webhook: hook.id, event: data.event, format: hook.format, status: res.status, attempts },
    });
  } catch (err) {
    await writeAudit({
      actor: "worker",
      action: "alert_failed",
      objectType: "alert",
      objectId: data.id,
      after: {
        webhook: hook.id,
        event: data.event,
        attempts,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    throw err;
  }
}

async function dispatchWebhook(job: WebhookJobData): Promise<void> {
  if (jobsEnabled()) {
    try {
      await enqueueWebhook(job);
      return;
    } catch (err) {
      logger.warn("alert.enqueue_failed", {
        webhook: job.webhookId,
        ...errorFields(err),
      });
    }
  }
  await deliverWebhook(job, 1);
}

const alertMails = new Map<string, number>();

async function auditAlertMail(alert: AlertPayload, after: Record<string, unknown>, failed: boolean): Promise<void> {
  await writeAudit({
    actor: "worker",
    action: failed ? "alert_failed" : "alert_delivered",
    objectType: "alert",
    objectId: alert.id,
    after: { channel: "email", event: alert.event, ...after },
  }).catch((err) => logger.error("alert.audit_failed", { alertEvent: alert.event, ...errorFields(err) }));
}

async function deliverAlertMail(alert: AlertPayload, recipients: string[]): Promise<void> {
  try {
    await sendMail({ to: recipients, ...alertMail(alert, env.NEXT_PUBLIC_APP_URL) });
  } catch (err) {
    const code = mailErrorCode(err);
    logger.warn("alert.mail_failed", { alertEvent: alert.event, err: code });
    await auditAlertMail(alert, { recipients: recipients.length, error: code }, true);
    return;
  }
  await auditAlertMail(alert, { recipients: recipients.length }, false);
}

function mailAlert(emails: AlertEmails | undefined, alert: AlertPayload): void {
  const recipients = alertMailRecipients(emails, alert.event);
  if (!recipients.length || !mailEnabled()) return;
  if (!claimCooldown(alertMails, alert.event, Date.now(), ALERT_MAIL_COOLDOWN_MS)) return;
  void deliverAlertMail(alert, recipients);
}

export async function fireAlert(
  event: WebhookEvent,
  message: string,
  context?: NotificationDraft | readonly NotificationDraft[],
): Promise<void> {
  try {
    const enterprise = await getEnterprise();
    const hooks = enterprise.alert_webhooks?.filter((h) => h.events.includes(event)) ?? [];
    const id = randomUUID();
    mailAlert(enterprise.alert_emails, { id, event, message, ts: new Date().toISOString() });
    if (hooks.length) {
      await Promise.allSettled(hooks.map((h) => dispatchWebhook({ id, webhookId: h.id, event, message })));
    }
  } catch (err) {
    logger.error("alert.fire_failed", { alertEvent: event, ...errorFields(err) });
  }
  if (context) await publishNotifications(context);
}

export function shouldAlert(err: unknown): boolean {
  if ((err as { requestScoped?: unknown }).requestScoped === true) return false;
  if (isRouterError(err, "no_healthy") || isRouterError(err, "signed_out")) return true;
  const status = (err as { status?: number }).status ?? 0;
  const code = (err as { code?: string }).code;
  if (code === "server_restarting" || code === "concurrency_limit_exceeded") return false;
  return status >= 500 || status === 429 || code === "no_capacity";
}

const UPSTREAM_NOTICE_BUCKET_MS = 10 * 60_000;

function upstreamReason(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && /^[a-z0-9_]{1,40}$/.test(code)) return code;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? `http_${status}` : "upstream_error";
}

function upstreamModel(err: unknown): string | null {
  const model = (err as { model?: unknown }).model;
  return typeof model === "string" && model ? model.slice(0, 120) : null;
}

export async function alertUpstreamFailure(err: unknown, now = Date.now()): Promise<void> {
  if (!shouldAlert(err)) return;
  const message = err instanceof Error ? withProviderReason(err.message, err) : "upstream failure";
  const reason = upstreamReason(err);
  const model = upstreamModel(err);
  await fireAlert("upstream_exhaustion", message, {
    type: "upstream_exhaustion",
    params: { reason, ...(model ? { model } : {}) },
    target: { kind: "logs", id: "", ...(model ? { params: { model } } : {}) },
    audience: { kind: "permission", permission: PERMISSIONS.PROVIDERS_READ, orgId: null, platformOnly: true },
    dedupeKey: `upstream_exhaustion:${reason}:${model ?? ""}:${Math.floor(now / UPSTREAM_NOTICE_BUCKET_MS)}`,
  });
}

const piiAlerts = new Map<string, number>();

export async function alertPiiBlocked(principal: Principal, entities: Iterable<string>, now = Date.now()): Promise<void> {
  const key = principal.key;
  const subject = key ? `key:${key.token_id}` : `user:${principal.userId}`;
  if (!claimCooldown(piiAlerts, subject, now, PII_ALERT_COOLDOWN_MS)) return;
  const who = key ? `key ${key.key_alias || key.key_name}` : `console user ${principal.userId}`;
  const where = principal.trace?.endpoint ? ` on ${principal.trace.endpoint}` : "";
  const names = [...new Set(entities)].sort();
  const orgId = (key ? key.org_id : principal.orgId) || null;
  await fireAlert("pii_blocked", `${who}: request${where} blocked by PII policy (${names.join(", ")})`, {
    type: "pii_blocked",
    params: { alias: key ? key.key_alias || key.key_name : "", entities: names },
    target: key ? { kind: "key", id: key.token_id } : { kind: "console-user", id: principal.userId },
    audience: { kind: "permission", permission: PERMISSIONS.SPEND_READ_ALL, orgId },
    dedupeKey: `pii_blocked:${subject}:${Math.floor(now / PII_ALERT_COOLDOWN_MS)}`,
  });
}

export async function alertKeyBlocked(
  key: { id: string; keyAlias: string; prefix: string; userId: string | null; orgId: string | null },
  actor: string,
  now = Date.now(),
): Promise<void> {
  const alias = key.keyAlias || key.prefix;
  await fireAlert("key_blocked", `key ${alias} was blocked by ${actor}`, {
    type: "key_blocked",
    params: { alias, actor },
    target: { kind: "key", id: key.id },
    audience: {
      kind: "permission",
      permission: PERMISSIONS.KEYS_READ_ALL,
      orgId: key.orgId,
      owners: key.userId ? [key.userId] : [],
    },
    dedupeKey: `key_blocked:${key.id}:${now}`,
  });
}
