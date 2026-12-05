import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveKnowledgeText } from "@/lib/rag/knowledge";
import { textDocumentBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: textDocumentBodySchema },
  ({ params, body }) => saveKnowledgeText({ ...body, storeId: params.id }),
);
