import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertConnectionOfStore } from "@/lib/app-api/knowledge";
import { disconnectKnowledgeConnection } from "@/lib/rag/sync/connections";
import { connectionParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: connectionParamsSchema },
  async ({ params }) => {
    await assertConnectionOfStore(params.id, params.connectionId);
    return disconnectKnowledgeConnection(params.connectionId);
  },
);
