import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertConnectionOfStore } from "@/lib/app-api/knowledge";
import { selectKnowledgeConnectionSite } from "@/lib/rag/sync/connections";
import { connectionParamsSchema, connectionSiteBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: connectionParamsSchema, body: connectionSiteBodySchema },
  async ({ params, body }) => {
    await assertConnectionOfStore(params.id, params.connectionId);
    return selectKnowledgeConnectionSite({ ...body, id: params.connectionId });
  },
);
