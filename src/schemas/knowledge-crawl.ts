import { z } from "zod";
import { MAX_PATTERNS, MAX_PATTERN_LENGTH, MAX_MATCH_URL_LENGTH, patternVerdict } from "@/lib/rag/crawl/patterns";
import { normalizeUrl, withScheme } from "@/lib/rag/crawl/urls";
import type { CrawlConfig } from "@/types/knowledge-crawl";

export const CRAWL_MODES = ["single", "sitemap", "site"] as const;
export const CRAWL_SCHEDULES = ["manual", "daily", "weekly", "monthly"] as const;
export const MAX_CRAWL_URLS = 10_000;
export const DEFAULT_CRAWL_URLS = 100;
export const MAX_CRAWL_DEPTH = 20;
export const DEFAULT_CRAWL_DEPTH = 8;
export const MAX_SOURCE_NAME = 120;

const crawlUrl = z
  .string()
  .max(MAX_MATCH_URL_LENGTH)
  .transform((value, ctx) => {
    const url = normalizeUrl(withScheme(value));
    if (!url) {
      ctx.addIssue({ code: "custom", message: "CRAWL_URL_INVALID" });
      return z.NEVER;
    }
    return url;
  });

export const crawlPatternSchema = z
  .object({
    type: z.enum(["glob", "regex"]),
    value: z.string().trim().min(1).max(MAX_PATTERN_LENGTH),
  })
  .refine((pattern) => patternVerdict(pattern).ok, { message: "CRAWL_PATTERN_INVALID", path: ["value"] });

const patternList = z.array(crawlPatternSchema).max(MAX_PATTERNS);

export const crawlConfigSchema = z.object({
  mode: z.enum(CRAWL_MODES),
  url: crawlUrl,
  maxUrls: z.number().int().min(1).max(MAX_CRAWL_URLS).default(DEFAULT_CRAWL_URLS),
  maxDepth: z.number().int().min(0).max(MAX_CRAWL_DEPTH).default(DEFAULT_CRAWL_DEPTH),
  include: patternList.default([]),
  exclude: patternList.default([]),
  respectRobots: z.boolean().default(true),
  includeSubdomains: z.boolean().default(false),
}) satisfies z.ZodType<CrawlConfig, unknown>;

const sourceFields = {
  folderId: z.string().min(1).max(64).nullable().default(null),
  name: z.string().trim().max(MAX_SOURCE_NAME).default(""),
  config: crawlConfigSchema,
  schedule: z.enum(CRAWL_SCHEDULES).default("manual"),
  autoRemove: z.boolean().default(false),
  autoDiscover: z.boolean().default(true),
};

export const createCrawlSourceSchema = z.object({ storeId: z.string().min(1).max(64), ...sourceFields });

export const updateCrawlSourceSchema = z.object({ id: z.string().min(1).max(64), ...sourceFields });

export const crawlPreviewSchema = z.object({
  storeId: z.string().min(1).max(64),
  mode: z.enum(CRAWL_MODES),
  url: crawlUrl,
  maxUrls: z.number().int().min(1).max(MAX_CRAWL_URLS).default(DEFAULT_CRAWL_URLS),
  include: patternList.default([]),
  exclude: patternList.default([]),
  respectRobots: z.boolean().default(true),
  includeSubdomains: z.boolean().default(false),
});
