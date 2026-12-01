import "server-only";

import db from "@/lib/db/prisma";
import { archivedBefore, dayFromKey, retentionHolds } from "@/lib/compliance-archive/plan";
import type { ArchiveDataset, RetentionHolds } from "@/types/archive";
import type { Enterprise } from "@/types/settings";

export async function archivedBeforeOf(dataset: ArchiveDataset): Promise<Date> {
  const [firstOpen, lastDone] = await Promise.all([
    db.orm.public.ComplianceArchiveRun.where((run) => run.status.in(["pending", "running", "failed"]))
      .where({ dataset })
      .orderBy((run) => run.day.asc())
      .select("dataset", "day", "status")
      .first(),
    db.orm.public.ComplianceArchiveRun.where((run) => run.status.in(["done", "expired"]))
      .where({ dataset })
      .orderBy((run) => run.day.desc())
      .select("dataset", "day", "status")
      .first(),
  ]);
  return archivedBefore(
    [firstOpen, lastDone].filter((run) => run !== null).map((run) => ({ ...run, day: dayFromKey(run.day) })),
  );
}

export async function archiveRetentionHolds(enterprise: Enterprise): Promise<RetentionHolds> {
  const settings = enterprise.compliance_archive;
  if (!settings?.enabled || !settings.datasets.length) return {};
  const byDataset: Partial<Record<ArchiveDataset, Date>> = {};
  for (const dataset of settings.datasets) byDataset[dataset] = await archivedBeforeOf(dataset);
  return retentionHolds(settings, byDataset);
}
