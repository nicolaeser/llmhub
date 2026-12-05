import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertConnectionOfStore } from "@/lib/app-api/knowledge";
import { deleteKnowledgeConnection, updateKnowledgeConnection } from "@/lib/rag/sync/connections";
import { connectionParamsSchema, connectionUpdateBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: connectionParamsSchema, body: connectionUpdateBodySchema },
  async ({ params, body }) => {
    await assertConnectionOfStore(params.id, params.connectionId);
    return updateKnowledgeConnection({ ...body, id: params.connectionId });
  },
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: connectionParamsSchema },
  async ({ params }) => {
    await assertConnectionOfStore(params.id, params.connectionId);
    return deleteKnowledgeConnection(params.connectionId);
  },
);
