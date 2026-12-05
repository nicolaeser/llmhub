import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { removeKnowledgeFile } from "@/lib/rag/knowledge";
import { knowledgeFileParamsSchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: knowledgeFileParamsSchema },
  ({ params }) => removeKnowledgeFile(params.id, params.fileId),
);
