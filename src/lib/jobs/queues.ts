import "server-only";

import { Queue, type DefaultJobOptions } from "bullmq";
import { getQueueConnectionOptions } from "./connection";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { ArchiveJobData, BackupJobData, MaintenanceJobData, ModelSyncJobData, PushJobData, QueueName, WebhookJobData } from "@/types/jobs";
import type { BackupTrigger } from "@/types/backup";

export const QUEUE_NAMES = {
  maintenance: "llmhub-maintenance",
  models: "llmhub-models",
  webhooks: "llmhub-webhooks",
  archive: "llmhub-archive",
  push: "llmhub-push",
  backup: "llmhub-backup",
} as const;

const ARCHIVE_REQUEST_DEDUP_MS = 60_000;
const DEFAULT_JOB_OPTIONS: DefaultJobOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 5_000 },
  removeOnComplete: { age: 86_400 },
  removeOnFail: { age: 604_800 },
};

const queues = new Map<QueueName, Queue>();

function getQueue<TData>(name: QueueName): Queue<TData> {
  const existing = queues.get(name);
  if (existing) return existing as Queue<TData>;
  const queue = new Queue<TData>(name, {
    connection: getQueueConnectionOptions(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  queue.on("error", (err) => {
    logger.error("queue.error", {
      queue: name,
      ...errorFields(err),
    });
  });
  queues.set(name, queue as Queue);
  return queue;
}

export function getMaintenanceQueue(): Queue<MaintenanceJobData> {
  return getQueue<MaintenanceJobData>(QUEUE_NAMES.maintenance);
}

export function getModelsQueue(): Queue<ModelSyncJobData> {
  return getQueue<ModelSyncJobData>(QUEUE_NAMES.models);
}

export function getArchiveQueue(): Queue<ArchiveJobData> {
  return getQueue<ArchiveJobData>(QUEUE_NAMES.archive);
}

export function enqueueArchiveRun() {
  return getArchiveQueue().add(QUEUE_NAMES.archive, {}, { deduplication: { id: "archive-request", ttl: ARCHIVE_REQUEST_DEDUP_MS } });
}

export function getBackupQueue(): Queue<BackupJobData> {
  return getQueue<BackupJobData>(QUEUE_NAMES.backup);
}

export function enqueueBackup(trigger: BackupTrigger) {
  return getBackupQueue().add(QUEUE_NAMES.backup, { trigger }, { attempts: 1, deduplication: { id: `backup-${trigger}` } });
}

export function enqueuePush(data: PushJobData) {
  return getQueue<PushJobData>(QUEUE_NAMES.push).add(QUEUE_NAMES.push, data, {
    attempts: 4,
    backoff: { type: "exponential", delay: 15_000 },
  });
}

function getWebhooksQueue(): Queue<WebhookJobData> {
  return getQueue<WebhookJobData>(QUEUE_NAMES.webhooks);
}

export function enqueueWebhook(data: WebhookJobData) {
  return getWebhooksQueue().add(QUEUE_NAMES.webhooks, data, {
    attempts: 8,
    backoff: { type: "exponential", delay: 10_000 },
    jobId: `${data.id}-${data.webhookId}`,
  });
}

export async function closeQueues(): Promise<void> {
  const open = [...queues.values()];
  queues.clear();
  await Promise.all(open.map((queue) => queue.close()));
}
