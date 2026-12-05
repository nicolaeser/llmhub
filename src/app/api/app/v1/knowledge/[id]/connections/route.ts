import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createKnowledgeConnection, listKnowledgeConnections } from "@/lib/rag/sync/connections";
import { connectionCreateBodySchema } from "@/schemas/app/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema }, ({ params }) =>
  listKnowledgeConnections(params.id),
);

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, body: connectionCreateBodySchema },
  ({ params, body }) => createKnowledgeConnection({ ...body, storeId: params.id }),
);
