import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { assertSourceOfStore } from "@/lib/app-api/knowledge";
import { updateSyncSource } from "@/lib/rag/sync/console";
import { sourceParamsSchema, syncSourceUpdateBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: sourceParamsSchema, body: syncSourceUpdateBodySchema },
  async ({ params, body }) => {
    await assertSourceOfStore(params.id, params.sourceId, "sync");
    return updateSyncSource({ ...body, id: params.sourceId });
  },
);
