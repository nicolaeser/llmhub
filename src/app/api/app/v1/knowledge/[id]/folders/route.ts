import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createKnowledgeFolder } from "@/lib/rag/knowledge";
import { createFolderBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: createFolderBodySchema },
  ({ params, body }) => createKnowledgeFolder({ ...body, storeId: params.id }),
);
