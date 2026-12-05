import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { removeKnowledgeDocuments } from "@/lib/rag/knowledge";
import { removeDocumentsBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: removeDocumentsBodySchema },
  ({ params, body }) => removeKnowledgeDocuments({ ...body, storeId: params.id }),
);
