import "server-only";

import type { VectorStoreRow } from "@/types/rag";

export async function assertStorageRoom(
  store: Pick<VectorStoreRow, "id" | "orgId" | "storageLimitMb">,
  addBytes: number,
): Promise<void> {
  void store;
  void addBytes;
}
