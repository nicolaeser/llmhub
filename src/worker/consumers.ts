import "server-only";

import { Worker, type WorkerOptions } from "bullmq";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { getQueueConnectionOptions } from "@/lib/jobs/connection";
import { QUEUE_NAMES } from "@/lib/jobs/queues";
import { processArchive, processBackup, processMaintenance, processModelSync, processPush, processWebhook } from "@/lib/jobs/processors";
import { wrapWorkerProcessor } from "@/lib/sentry/worker-jobs";
import type { ArchiveJobData, BackupJobData, MaintenanceJobData, ModelSyncJobData, PushJobData, WebhookJobData } from "@/types/jobs";

const CONCURRENCY = 1;
const LOCK_DURATION_MS = 60_000;
const STALLED_INTERVAL_MS = 30_000;
const MAX_STALLED_COUNT = 2;

function workerOptions(): WorkerOptions {
  return {
    connection: getQueueConnectionOptions(),
    concurrency: CONCURRENCY,
    lockDuration: LOCK_DURATION_MS,
    stalledInterval: STALLED_INTERVAL_MS,
    maxStalledCount: MAX_STALLED_COUNT,
  };
}

function attachListeners(worker: Worker): void {
  worker.on("failed", (job, err) => {
    logger.error("worker.job.failed", {
      queue: worker.name,
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      ...errorFields(err),
    });
  });
  worker.on("stalled", (jobId) => {
    logger.warn("worker.job.stalled", { queue: worker.name, jobId });
  });
  worker.on("error", (err) => {
    logger.error("worker.error", {
      queue: worker.name,
      ...errorFields(err),
    });
  });
}

export function buildQueueWorkers(): Worker[] {
  const workers = [
    new Worker(QUEUE_NAMES.maintenance, wrapWorkerProcessor<MaintenanceJobData>(QUEUE_NAMES.maintenance, processMaintenance), workerOptions()),
    new Worker(QUEUE_NAMES.models, wrapWorkerProcessor<ModelSyncJobData>(QUEUE_NAMES.models, processModelSync), workerOptions()),
    new Worker(QUEUE_NAMES.webhooks, wrapWorkerProcessor<WebhookJobData>(QUEUE_NAMES.webhooks, processWebhook), workerOptions()),
    new Worker(QUEUE_NAMES.push, wrapWorkerProcessor<PushJobData>(QUEUE_NAMES.push, processPush), workerOptions()),
    new Worker(QUEUE_NAMES.archive, wrapWorkerProcessor<ArchiveJobData>(QUEUE_NAMES.archive, processArchive), workerOptions()),
    new Worker(QUEUE_NAMES.backup, wrapWorkerProcessor<BackupJobData>(QUEUE_NAMES.backup, processBackup), workerOptions()),
  ];
  workers.forEach(attachListeners);
  return workers;
}
