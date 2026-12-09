import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertSourceOfStore } from "@/lib/app-api/knowledge";
import { updateCrawlSource } from "@/lib/rag/crawl/console";
import { crawlSourceUpdateBodySchema, sourceParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: sourceParamsSchema, body: crawlSourceUpdateBodySchema },
  async ({ params, body }) => {
    await assertSourceOfStore(params.id, params.sourceId, "crawl");
    return { source: await updateCrawlSource({ ...body, id: params.sourceId }) };
  },
);
