import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { checkCrawlPatterns } from "@/lib/app-api/knowledge";
import { crawlPatternCheckBodySchema } from "@/schemas/app/knowledge";
import type { CrawlPattern } from "@/types/knowledge-crawl";

export const dynamic = "force-dynamic";

type PatternCheck = { include?: CrawlPattern[]; exclude?: CrawlPattern[]; url?: string };

export const POST = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE, body: crawlPatternCheckBodySchema }, ({ body }) => {
  const input = body as PatternCheck;
  return checkCrawlPatterns({ include: input.include ?? [], exclude: input.exclude ?? [], url: input.url });
});
