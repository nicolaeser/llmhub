import "server-only";

import { QUEUE_NAMES } from "@/lib/jobs/queues";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { reportWorkerJobFailure } from "@/lib/sentry/worker-jobs";
import type { BackupTrigger } from "@/types/backup";
import type { GlobalWithWorkerBoot } from "@/types/jobs";

async function runBackupOnce(trigger: BackupTrigger): Promise<void> {
  const { logBackupTick, runBackupTick } = await import("@/lib/backup/runner");
  logBackupTick(await runBackupTick(trigger));
}

export function runBackupInProcess(trigger: BackupTrigger = "schedule"): Promise<void> {
  const g = globalThis as GlobalWithWorkerBoot;
  if (g.__llmhubBackupRun) return g.__llmhubBackupRun;
  const run = runBackupOnce(trigger)
    .catch((err) => {
      logger.error("backup.tick_failed", errorFields(err));
      reportWorkerJobFailure(err, { queue: QUEUE_NAMES.backup, finalAttempt: true });
    })
    .finally(() => {
      g.__llmhubBackupRun = undefined;
    });
  g.__llmhubBackupRun = run;
  return run;
}
