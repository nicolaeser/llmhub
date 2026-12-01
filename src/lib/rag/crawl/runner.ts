import "server-only";

import type { SourceRunner } from "@/types/knowledge";

export const runCrawlSource: SourceRunner = async () => {
  throw new Error("SOURCE_KIND_UNAVAILABLE");
};
