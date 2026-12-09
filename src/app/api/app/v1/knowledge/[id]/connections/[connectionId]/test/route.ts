import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertConnectionOfStore } from "@/lib/app-api/knowledge";
import { testKnowledgeConnection } from "@/lib/rag/sync/connections";
import { connectionParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const maxDuration = 60;

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: connectionParamsSchema },
  async ({ params }) => {
    await assertConnectionOfStore(params.id, params.connectionId);
    return testKnowledgeConnection(params.connectionId);
  },
);
