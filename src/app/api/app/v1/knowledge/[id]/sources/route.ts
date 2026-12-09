import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadKnowledgeStore } from "@/lib/rag/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_READ, params: idParamsSchema }, async ({ params }) => {
  const { store, detail } = await loadKnowledgeStore(params.id, false);
  return { sources: detail.sources, store };
});
