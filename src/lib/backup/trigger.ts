import "server-only";

import { enqueueBackup } from "@/lib/jobs/queues";
import { runBackupInProcess } from "@/worker/backup";
import { getWorkerMode } from "@/worker/health";

export async function requestBackup(): Promise<void> {
  if (getWorkerMode() === "bullmq") {
    await enqueueBackup("manual");
    return;
  }
  void runBackupInProcess("manual");
}
