import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { previewCrawlSource } from "@/lib/rag/crawl/console";
import { crawlPreviewBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const maxDuration = 30;

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: crawlPreviewBodySchema },
  ({ params, body }) => previewCrawlSource({ ...body, storeId: params.id }),
);
