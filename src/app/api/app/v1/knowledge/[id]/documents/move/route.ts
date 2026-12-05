import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { moveKnowledgeDocuments } from "@/lib/rag/knowledge";
import { moveDocumentsBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: moveDocumentsBodySchema },
  ({ params, body }) => moveKnowledgeDocuments({ ...body, storeId: params.id }),
);
