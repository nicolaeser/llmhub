import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { runKnowledgeSource } from "@/lib/rag/knowledge";
import { sourceParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: sourceParamsSchema }, ({ params }) =>
  runKnowledgeSource({ storeId: params.id, id: params.sourceId }),
);
