import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createCrawlSource } from "@/lib/rag/crawl/console";
import { crawlSourceCreateBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: crawlSourceCreateBodySchema },
  async ({ params, body }) => ({ source: await createCrawlSource({ ...body, storeId: params.id }) }),
);
