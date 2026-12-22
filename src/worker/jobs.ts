import "server-only";

import { maintainContentStorage } from "@/lib/gateway/request-logs/content-storage";
import { purgeAuthRecords } from "@/lib/auth/cleanup";
import { ATTEMPT_RETENTION_MS } from "@/lib/auth/throttle";
import db from "@/lib/db/prisma";
import { sweepExpiredHolds } from "@/lib/gateway/billing/budget-hold";
import { fireAlert } from "@/lib/alerts/notify";
import { loadBudgetHolders, notifyBudgetThresholds } from "@/lib/notifications/detect-budgets";
import { notifyConnectTransitions } from "@/lib/notifications/detect-connect";
import { notifyHealthTransitions } from "@/lib/notifications/detect-health";
import { notifyLimitWindows } from "@/lib/notifications/detect-limits";
import { notifySecurityActivity } from "@/lib/notifications/detect-security";
import { notifyUpdateState } from "@/lib/notifications/detect-updates";
import { purgeOldNotifications } from "@/lib/notifications/maintenance";
import { sendDigests } from "@/lib/notifications/digest";
import { checkPushReceipts } from "@/lib/notifications/push";
import { pushRecheckReminders } from "@/lib/notifications/push-reminders";
import { runPendingBatches } from "@/lib/gateway/endpoints/batches";
import { refreshDueLogins, syncLoginJournal } from "@/lib/gateway/upstreams/credentials";
import { pruneSupersededLogins } from "@/lib/providers/account-match";
import { pruneSubAddLinks } from "@/lib/providers/sub-add-prune";
import { runAutoResets } from "@/lib/gateway/upstreams/reset-redeem";
import { refreshDueLimits } from "@/lib/providers/limit-refresh";
import { runWindowKickoffs } from "@/lib/providers/window-kickoff";
import { syncDueConnectLinks } from "@/lib/connect/link-sync";
import { purgeLateShareActivity } from "@/lib/connect/share-purge";
import { pruneOAuth } from "@/lib/oauth/prune";
import { crossedThresholds, forecastBudget } from "@/lib/usage/forecast";
import { purgeStoredObjects } from "@/lib/gateway/storage/objects";
import { purgeChatAttachments } from "@/lib/chat/attachments";
import { purgeIdempotencyKeys } from "@/lib/gateway/storage/idempotency";
import { runPendingIngests } from "@/lib/rag/ingest";
import { expireVectorStores, purgeOrphanUploads } from "@/lib/rag/stores";
import { runDueSources } from "@/lib/rag/sources";
import { runDueDocsCrawls } from "@/lib/mcp/docs-job";
import { runDueDocsBuilds } from "@/lib/mcp/docs-build";
import { purgeExpiredDocs } from "@/lib/mcp/docs-retention";
import { syncVectorIndex } from "@/lib/rag/vector-index";
import { getAlertState, getEnterprise, saveAlertState } from "@/lib/settings/enterprise";
import { DEFAULT_DOCS_RETENTION_DAYS, DEFAULT_OBJECT_RETENTION_DAYS } from "@/lib/settings/retention-defaults";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { QUEUE_NAMES } from "@/lib/jobs/queues";
import { runUsageReports } from "@/lib/reports/usage-report";
import { revalidateSsoSessions } from "@/lib/auth/sso-sessions";
import { reportWorkerJobFailure } from "@/lib/sentry/worker-jobs";
import { runErrorRateAlerts, runKeyExpiryAlerts, runLatencyAlerts, runSpendAnomalyAlerts } from "./alert-checks";
import { pruneOrphanAttachments } from "@/lib/gateway/request-logs/attachment-store";
import { retentionCutoff } from "./retention";
import { contentStoragePolicy, runRetentionSweep } from "./retention-sweep";
import { archiveRetentionHolds } from "@/lib/compliance-archive/holds";
import { holdArchivedTables } from "@/lib/compliance-archive/plan";
import type { RetentionHolds } from "@/types/archive";
import type { Enterprise } from "@/types/settings";
import type { MaintenanceSweepResult, SpendResetRow } from "@/types/jobs";
import { money } from "@/lib/utils/money";
import { resealStoredSecrets } from "@/lib/secrets/reseal";

async function runNotificationSweep(now: Date): Promise<number> {
  const jobs: [string, () => Promise<number>][] = [
    ["notify_limits", () => notifyLimitWindows()],
    ["notify_health", () => notifyHealthTransitions(now.getTime())],
    ["notify_updates", () => notifyUpdateState()],
    ["notify_connect", () => notifyConnectTransitions(now)],
    ["notify_security", () => notifySecurityActivity(now)],
    ["notify_retention", () => purgeOldNotifications(now)],
    ["push_receipts", () => checkPushReceipts(now)],
    ["push_recheck_reminders", () => pushRecheckReminders(now)],
    ["digests", () => sendDigests(now)],
  ];
  let total = 0;
  for (const [name, job] of jobs) total += await runSweepJob(name, job);
  return total;
}

export async function runSweepJob(name: string, job: () => Promise<number>): Promise<number> {
  try {
    return await job();
  } catch (err) {
    logger.error("worker.job_failed", { job: name, ...errorFields(err) });
    reportWorkerJobFailure(err, { queue: QUEUE_NAMES.maintenance, step: name, finalAttempt: true });
    return 0;
  }
}

async function sweepSettings() {
  try {
    return await getEnterprise();
  } catch (err) {
    logger.error("worker.settings_failed", errorFields(err));
    reportWorkerJobFailure(err, { queue: QUEUE_NAMES.maintenance, step: "settings", finalAttempt: true });
    return null;
  }
}

async function retentionHolds(enterprise: Enterprise): Promise<RetentionHolds> {
  try {
    return await archiveRetentionHolds(enterprise);
  } catch (err) {
    logger.error("worker.job_failed", { job: "archive_holds", ...errorFields(err) });
    reportWorkerJobFailure(err, { queue: QUEUE_NAMES.maintenance, step: "archive_holds", finalAttempt: true });
    const settings = enterprise.compliance_archive;
    return settings ? holdArchivedTables(settings) : {};
  }
}

export function logMaintenanceSweep(result: MaintenanceSweepResult | null): void {
  if (result && Object.values(result).some((count) => count > 0)) logger.info("worker.tick", result);
}

export async function runMaintenanceSweep(now = new Date()): Promise<MaintenanceSweepResult> {
  const startedAt = Date.now();
  const attemptCutoff = new Date(now.getTime() - ATTEMPT_RETENTION_MS);
  const [sessions, resetTokens, loginAttempts, tempBudgets, budgetHolds, rotatedKeys] = await Promise.all([
    db.orm.public.Session.where((session) => session.expiresAt.lt(now)).deleteAndCount(),
    db.orm.public.PasswordResetToken.where((token, { fns }) => fns.or(token.expiresAt.lt(now), token.usedAt.isNotNull())).deleteAndCount(),
    db.orm.public.LoginAttempt.where((attempt) => attempt.createdAt.lt(attemptCutoff)).deleteAndCount(),
    db.orm.public.TempBudget.where((boost) => boost.until.lt(now)).deleteAndCount(),
    sweepExpiredHolds(now),
    db.orm.public.VirtualKey.where((key, { fns }) => fns.and(key.prevHashUntil.isNotNull(), key.prevHashUntil.lt(now))).updateAndCount({
      prevHash: "",
      prevHashUntil: null,
    }),
  ]);
  const auth = await purgeAuthRecords(now);

  const result: MaintenanceSweepResult = {
    sessions: sessions + auth.sessions,
    resetTokens,
    loginAttempts,
    tempBudgets,
    budgetHolds,
    rotatedKeys,
    resealedSecrets: 0,
    requestLogs: 0,
    requestContents: 0,
    contentRows: 0,
    spendEvents: 0,
    auditLogs: 0,
    securityEvents: 0,
    toolExecutions: 0,
    approvalRequests: 0,
    usageRows: 0,
    usageLabelRows: 0,
    retentionBacklog: 0,
    storedObjects: 0,
    batches: 0,
    vectorFiles: 0,
    vectorStores: 0,
    knowledgeSources: 0,
    docsCrawls: 0,
    docsBuilds: 0,
    docsPurged: 0,
    reports: 0,
    loginJournal: 0,
    signIns: 0,
    supersededLogins: 0,
    subAddLinks: 0,
    limits: 0,
    resets: 0,
    kickoffs: 0,
    connectLinks: 0,
    connectPurged: 0,
    oauth: 0,
    notifications: 0,
  };

  result.resealedSecrets = await runSweepJob("app_secret_change", () => resealStoredSecrets(now));
  const enterprise = await sweepSettings();
  if (enterprise) {
    const holds = await retentionHolds(enterprise);
    result.contentRows = await runSweepJob("content_storage", () => maintainContentStorage(contentStoragePolicy(enterprise, now, holds)));
    await runSweepJob("retention", async () => {
      const run = await runRetentionSweep(enterprise, now, { holds });
      if (!run) return 0;
      Object.assign(result, run.deleted, { retentionBacklog: run.backlog.length });
      return Object.values(run.deleted).reduce((sum, count) => sum + count, 0);
    });
    result.storedObjects = await runSweepJob("stored_objects", () =>
      purgeStoredObjects({
        generatedBefore: retentionCutoff(enterprise.object_retention_days ?? DEFAULT_OBJECT_RETENTION_DAYS, now),
        uploadsBefore: retentionCutoff(enterprise.file_retention_days ?? 0, now),
      }),
    );
    result.docsPurged = await runSweepJob(
      "mcp_docs_retention",
      async () => (await purgeExpiredDocs(enterprise.docs_retention_days ?? DEFAULT_DOCS_RETENTION_DAYS, now)).rows,
    );
  }
  result.storedObjects += await runSweepJob("idempotency_keys", () => purgeIdempotencyKeys(now));
  result.batches = await runSweepJob("batches", () => runPendingBatches());
  result.vectorStores = await runSweepJob("vector_stores", () => expireVectorStores(now));
  result.storedObjects += await runSweepJob("orphan_uploads", () => purgeOrphanUploads(now));
  result.storedObjects += await runSweepJob("log_attachments", () => pruneOrphanAttachments(now));
  result.storedObjects += await runSweepJob("chat_attachments", () => purgeChatAttachments(now));
  result.vectorFiles = await runSweepJob("vector_ingests", () => runPendingIngests());
  result.vectorFiles += await runSweepJob("vector_index", () => syncVectorIndex(now));
  result.knowledgeSources = await runSweepJob("knowledge_sources", () => runDueSources(now));
  result.docsCrawls = await runSweepJob("mcp_docs_crawls", () => runDueDocsCrawls(now));
  result.docsBuilds = await runSweepJob("mcp_docs_builds", () => runDueDocsBuilds(now));
  await runSweepJob("spend_resets", () => runSpendResets(now));
  await runSweepJob("budget_alerts", () => runBudgetAlerts());
  await runSweepJob("spend_anomaly_alerts", () => runSpendAnomalyAlerts(now));
  await runSweepJob("error_rate_alerts", () => runErrorRateAlerts(now));
  await runSweepJob("latency_alerts", () => runLatencyAlerts(now));
  await runSweepJob("key_expiry_alerts", () => runKeyExpiryAlerts(now));
  result.reports = await runSweepJob("usage_reports", () => runUsageReports(now));
  await runSweepJob("sso_revalidation", () => revalidateSsoSessions(now));
  result.loginJournal = await runSweepJob("login_journal", () => syncLoginJournal(now.getTime()));
  result.signIns = await runSweepJob("sign_in_refresh", () => refreshDueLogins(now.getTime()));
  result.supersededLogins = await runSweepJob("superseded_logins", async () => (await pruneSupersededLogins("worker")).length);
  result.subAddLinks = await runSweepJob("sub_add_links", async () => (await pruneSubAddLinks("worker", now.getTime())).length);
  result.limits = await runSweepJob("subscription_limits", () => refreshDueLimits(now.getTime() + Date.now() - startedAt));
  result.resets = await runSweepJob("auto_resets", () => runAutoResets(now.getTime()));
  result.kickoffs = await runSweepJob("window_kickoffs", () => runWindowKickoffs(now.getTime() + Date.now() - startedAt));
  result.connectLinks = await runSweepJob("connect_links", () => syncDueConnectLinks(now.getTime()));
  result.connectPurged = await runSweepJob("connect_share_purge", () => purgeLateShareActivity(now.getTime()));
  result.oauth = await runSweepJob("oauth", () => pruneOAuth(now));
  result.notifications = await runNotificationSweep(now);
  return result;
}

const RESET_FIELDS = ["id", "budgetDuration", "spendResetAt", "createdAt"] as const;

async function resetElapsedPeriods(
  rows: SpendResetRow[],
  now: Date,
  reset: (where: { id: string; spendResetAt: Date | null }) => Promise<number>,
): Promise<number> {
  const { periodElapsed } = await import("@/lib/gateway/billing/period");
  let n = 0;
  for (const row of rows) {
    if (!periodElapsed(row.budgetDuration, row.spendResetAt, now, row.createdAt)) continue;
    n += await reset({ id: row.id, spendResetAt: row.spendResetAt });
  }
  return n;
}

export function budgetAlertStamp(cap: number, highest: number, period: string): string {
  const base = `${Math.round(cap)}:${highest}`;
  return period && period !== "open" ? `${base}:${period}` : base;
}

export async function runSpendResets(now = new Date()): Promise<number> {
  const data = { spend: "0", spendResetAt: now };
  let n = 0;
  n += await resetElapsedPeriods(
    await db.orm.public.VirtualKey.where((row) => row.budgetDuration.neq(""))
      .select(...RESET_FIELDS)
      .all(),
    now,
    (where) => db.orm.public.VirtualKey.where(where).updateAndCount(data),
  );
  n += await resetElapsedPeriods(
    await db.orm.public.User.where((row) => row.budgetDuration.neq(""))
      .select(...RESET_FIELDS)
      .all(),
    now,
    (where) => db.orm.public.User.where(where).updateAndCount(data),
  );
  n += await resetElapsedPeriods(
    await db.orm.public.Member.where((row) => row.budgetDuration.neq(""))
      .select(...RESET_FIELDS)
      .all(),
    now,
    (where) => db.orm.public.Member.where(where).updateAndCount(data),
  );
  n += await resetElapsedPeriods(
    await db.orm.public.Team.where((row) => row.budgetDuration.neq(""))
      .select(...RESET_FIELDS)
      .all(),
    now,
    (where) => db.orm.public.Team.where(where).updateAndCount(data),
  );
  n += await resetElapsedPeriods(
    await db.orm.public.Organization.where((row) => row.budgetDuration.neq(""))
      .select(...RESET_FIELDS)
      .all(),
    now,
    (where) => db.orm.public.Organization.where(where).updateAndCount(data),
  );
  n += await resetElapsedPeriods(
    await db.orm.public.Project.where((row) => row.budgetDuration.neq(""))
      .select(...RESET_FIELDS)
      .all(),
    now,
    (where) => db.orm.public.Project.where(where).updateAndCount(data),
  );
  return n;
}

export async function runBudgetAlerts(): Promise<number> {
  const enterprise = await getEnterprise();
  const thresholds = enterprise.budget_alert_thresholds?.length ? enterprise.budget_alert_thresholds : [50, 80, 100];
  const state = await getAlertState("budget");
  const holders = await loadBudgetHolders();
  const entities = holders.map(({ kind, id, alias, spend, cap, period }) => ({ kind, id, alias, spend, cap, period }));
  let fired = 0;
  for (const entity of entities) {
    if (entity.cap <= 0) continue;
    const crossed = crossedThresholds(forecastBudget(entity.spend, entity.cap, 30).pctUsed, thresholds);
    const highest = crossed[crossed.length - 1];
    if (highest == null) continue;
    const stamp = budgetAlertStamp(entity.cap, highest, entity.period);
    const key = `${entity.kind}:${entity.id}`;
    if (state[key] === stamp) continue;
    await fireAlert("budget_threshold", `${entity.kind} ${entity.alias} crossed ${highest}% (${entity.spend}/${entity.cap})`);
    await db.orm.public.GatewayAuditLog.create({
      actor: "worker",
      action: "budget_alert",
      objectType: entity.kind,
      objectId: entity.id,
      afterJson: JSON.stringify({
        threshold: highest,
        spend: money(entity.spend),
        cap: entity.cap,
      }),
    });
    state[key] = stamp;
    fired += 1;
  }
  if (fired) await saveAlertState("budget", state);
  await notifyBudgetThresholds(holders, thresholds).catch((err) => logger.error("notification.budget_failed", errorFields(err)));
  return fired;
}
