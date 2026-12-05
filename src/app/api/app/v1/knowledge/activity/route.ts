import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { storeIdList } from "@/lib/app-api/knowledge";
import { loadKnowledgeActivity } from "@/lib/rag/knowledge";
import { storeActivityQuerySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_READ, query: storeActivityQuerySchema }, ({ query }) =>
  loadKnowledgeActivity({ storeIds: storeIdList(query.storeIds) }),
);
