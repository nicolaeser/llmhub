import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createSyncSource } from "@/lib/rag/sync/console";
import { syncSourceCreateBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const maxDuration = 60;

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: syncSourceCreateBodySchema },
  ({ params, body }) => createSyncSource({ ...body, storeId: params.id }),
);
