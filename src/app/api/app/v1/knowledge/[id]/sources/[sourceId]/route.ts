import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteKnowledgeSource } from "@/lib/rag/knowledge";
import { sourceDeleteQuerySchema, sourceParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: sourceParamsSchema, query: sourceDeleteQuerySchema },
  ({ params, query }) =>
    deleteKnowledgeSource({ storeId: params.id, id: params.sourceId, removeDocuments: query.removeDocuments ?? false }),
);
