import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteKnowledge, loadKnowledgeStore, updateKnowledge } from "@/lib/rag/knowledge";
import { knowledgeUpdateSchema } from "@/schemas/app/guardrails";
import { storeDetailQuerySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_READ, params: idParamsSchema, query: storeDetailQuerySchema },
  ({ params, query }) => loadKnowledgeStore(params.id, query.setup ?? true),
);

export const PATCH = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: knowledgeUpdateSchema },
  ({ params, body }) => updateKnowledge({ ...body, id: params.id }),
);

export const DELETE = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema }, ({ params }) =>
  deleteKnowledge(params.id),
);
