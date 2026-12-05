import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { readKnowledgeText, saveKnowledgeText } from "@/lib/rag/knowledge";
import { documentParamsSchema, textDocumentBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_READ, params: documentParamsSchema }, ({ params }) =>
  readKnowledgeText({ storeId: params.id, fileId: params.fileId }),
);

export const PUT = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: documentParamsSchema, body: textDocumentBodySchema },
  ({ params, body }) => saveKnowledgeText({ ...body, storeId: params.id, fileId: params.fileId }),
);
