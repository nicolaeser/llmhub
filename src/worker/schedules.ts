import "server-only";

import { QUEUE_NAMES, getArchiveQueue, getBackupQueue, getMaintenanceQueue, getModelsQueue } from "@/lib/jobs/queues";
import { BACKUP_TICK_MS } from "@/lib/backup/schedule";
import { ARCHIVE_INTERVAL_MS } from "./archive-schedule";

const MAINTENANCE_INTERVAL_MS = 60_000;
const MODEL_SYNC_INTERVAL_MS = 7_200_000;
const MODEL_SYNC_BOOT_DEDUP_MS = 600_000;

export async function registerWorkerSchedules(): Promise<void> {
  await getMaintenanceQueue().upsertJobScheduler(
    QUEUE_NAMES.maintenance,
    { every: MAINTENANCE_INTERVAL_MS },
    { name: QUEUE_NAMES.maintenance, data: {} },
  );
  const models = getModelsQueue();
  await models.upsertJobScheduler(QUEUE_NAMES.models, { every: MODEL_SYNC_INTERVAL_MS }, { name: QUEUE_NAMES.models, data: {} });
  await models.add(QUEUE_NAMES.models, {}, { deduplication: { id: "model-sync-boot", ttl: MODEL_SYNC_BOOT_DEDUP_MS } });
  await getArchiveQueue().upsertJobScheduler(QUEUE_NAMES.archive, { every: ARCHIVE_INTERVAL_MS }, { name: QUEUE_NAMES.archive, data: {} });
  await getBackupQueue().upsertJobScheduler(
    QUEUE_NAMES.backup,
    { every: BACKUP_TICK_MS },
    { name: QUEUE_NAMES.backup, data: {}, opts: { attempts: 1 } },
  );
}
