import "server-only";

import type { SourceRunner } from "@/types/knowledge";

export const runSyncSource: SourceRunner = async () => {
  throw new Error("SOURCE_KIND_UNAVAILABLE");
};
