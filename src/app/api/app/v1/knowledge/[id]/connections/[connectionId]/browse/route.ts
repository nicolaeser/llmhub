import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertConnectionOfStore } from "@/lib/app-api/knowledge";
import { browseConnection } from "@/lib/rag/sync/console";
import { browseBodySchema, connectionParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const maxDuration = 60;

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: connectionParamsSchema, body: browseBodySchema },
  async ({ params, body }) => {
    await assertConnectionOfStore(params.id, params.connectionId);
    return browseConnection({ ...body, connectionId: params.connectionId });
  },
);
