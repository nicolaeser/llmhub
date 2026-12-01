import "server-only";

import prisma from "@/lib/db/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { companyOf } from "@/lib/auth/scope";
import { GateError } from "@/lib/gateway/errors";
import { companyPolicy, knowledgeSettings } from "@/lib/rag/access";
import type { AuthenticatedSession } from "@/types/auth";
import type { KnowledgeSettings, StorageMeter, StorageUsageView } from "@/types/knowledge";
import type { VectorStoreRow } from "@/types/rag";

const MB = 1024 * 1024;
const BACKFILL_BATCH = 500;

type StoreLimitRow = Pick<VectorStoreRow, "id" | "orgId" | "storageLimitMb">;

export function mbToBytes(mb: number | null | undefined): number | null {
  return mb && mb > 0 ? mb * MB : null;
}

export function storeLimitMb(store: Pick<VectorStoreRow, "storageLimitMb">, settings: KnowledgeSettings): number | null {
  return store.storageLimitMb ?? settings.store_limit_mb;
}

async function usedBytes(where: Prisma.VectorStoreFileWhereInput): Promise<number> {
  const sum = await prisma.vectorStoreFile.aggregate({ where, _sum: { bytes: true, usageBytes: true } });
  return (sum._sum.bytes ?? 0) + (sum._sum.usageBytes ?? 0);
}

export function documentBytes(row: { bytes: number; usageBytes: number }): number {
  return row.bytes + row.usageBytes;
}

type LimitCheck = { limitBytes: number | null; where: Prisma.VectorStoreFileWhereInput };

async function limitChecks(store: StoreLimitRow, createdBy: string | undefined): Promise<LimitCheck[]> {
  const settings = await knowledgeSettings();
  const policy = store.orgId ? await companyPolicy(store.orgId) : null;
  const checks: LimitCheck[] = [
    { limitBytes: mbToBytes(storeLimitMb(store, settings)), where: { storeId: store.id } },
    { limitBytes: mbToBytes(settings.storage_limit_mb), where: {} },
  ];
  if (store.orgId) {
    checks.push({
      limitBytes: mbToBytes(policy?.storageLimitMb ?? settings.company_limit_mb),
      where: { store: { orgId: store.orgId } },
    });
    if (createdBy) {
      checks.push({ limitBytes: mbToBytes(policy?.userLimitMb), where: { createdBy, store: { orgId: store.orgId } } });
    }
  }
  return checks.filter((check) => check.limitBytes !== null);
}

export async function storageRoomLeft(store: StoreLimitRow, createdBy?: string): Promise<number | null> {
  const checks = await limitChecks(store, createdBy);
  if (!checks.length) return null;
  const used = await Promise.all(checks.map((check) => usedBytes(check.where)));
  return Math.min(...checks.map((check, index) => check.limitBytes! - used[index]!));
}

export async function assertStorageRoom(store: StoreLimitRow, addBytes: number, createdBy?: string): Promise<void> {
  const left = await storageRoomLeft(store, createdBy);
  if (left !== null && addBytes > left) throw new Error("STORAGE_LIMIT_REACHED");
}

export async function assertApiStorageRoom(store: StoreLimitRow, addBytes: number): Promise<void> {
  try {
    await assertStorageRoom(store, addBytes);
  } catch (err) {
    if (err instanceof Error && err.message === "STORAGE_LIMIT_REACHED") {
      throw new GateError(400, "invalid_request", "the storage limit for this vector store or its company is reached", {
        param: "file_id",
      });
    }
    throw err;
  }
}

export async function pendingAttachBytes(storeId: string, fileIds: string[]): Promise<number> {
  const ids = [...new Set(fileIds)];
  if (!ids.length) return 0;
  const attached = await prisma.vectorStoreFile.findMany({
    where: { storeId, fileId: { in: ids } },
    select: { fileId: true },
  });
  const known = new Set(attached.map((row) => row.fileId));
  const fresh = ids.filter((id) => !known.has(id));
  if (!fresh.length) return 0;
  const sum = await prisma.storedObject.aggregate({ where: { id: { in: fresh } }, _sum: { bytes: true } });
  return sum._sum.bytes ?? 0;
}

export async function storeStorageBytes(ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(ids.map((id) => [id, 0]));
  if (!ids.length) return out;
  const rows = await prisma.vectorStoreFile.groupBy({
    by: ["storeId"],
    where: { storeId: { in: ids } },
    _sum: { bytes: true, usageBytes: true },
  });
  for (const row of rows) out.set(row.storeId, (row._sum.bytes ?? 0) + (row._sum.usageBytes ?? 0));
  return out;
}

export async function companyStorageBytes(orgIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(orgIds.map((id) => [id, 0]));
  if (!orgIds.length) return out;
  const stores = await prisma.vectorStore.findMany({ where: { orgId: { in: orgIds } }, select: { id: true, orgId: true } });
  const bytes = await storeStorageBytes(stores.map((store) => store.id));
  for (const store of stores) {
    if (!store.orgId) continue;
    out.set(store.orgId, (out.get(store.orgId) ?? 0) + (bytes.get(store.id) ?? 0));
  }
  return out;
}

function meter(usedBytes: number, limitMb: number | null): StorageMeter {
  return { usedBytes, limitBytes: mbToBytes(limitMb) };
}

export async function storageUsage(session: AuthenticatedSession): Promise<StorageUsageView> {
  const settings = await knowledgeSettings();
  const company = companyOf(session);
  if (!company) {
    return { global: meter(await usedBytes({}), settings.storage_limit_mb), company: null, user: null };
  }
  const policy = await companyPolicy(company);
  const [companyUsed, userUsed] = await Promise.all([
    usedBytes({ store: { orgId: company } }),
    policy?.userLimitMb ? usedBytes({ createdBy: session.user.id, store: { orgId: company } }) : Promise.resolve(0),
  ]);
  return {
    global: { usedBytes: 0, limitBytes: null },
    company: meter(companyUsed, policy?.storageLimitMb ?? settings.company_limit_mb),
    user: policy?.userLimitMb ? meter(userUsed, policy.userLimitMb) : null,
  };
}

export async function backfillDocumentBytes(): Promise<number> {
  let filled = 0;
  for (;;) {
    const rows = await prisma.vectorStoreFile.findMany({
      where: { bytes: 0, file: { bytes: { gt: 0 } } },
      select: { storeId: true, fileId: true, file: { select: { bytes: true } } },
      take: BACKFILL_BATCH,
    });
    if (!rows.length) return filled;
    for (const row of rows) {
      const { count } = await prisma.vectorStoreFile.updateMany({
        where: { storeId: row.storeId, fileId: row.fileId, bytes: 0 },
        data: { bytes: row.file.bytes },
      });
      filled += count;
    }
    if (rows.length < BACKFILL_BATCH) return filled;
  }
}
