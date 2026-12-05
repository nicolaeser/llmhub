import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createKnowledge, loadKnowledge } from "@/lib/rag/knowledge";
import { knowledgeCreateSchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_READ }, () => loadKnowledge());

export const POST = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE, body: knowledgeCreateSchema }, ({ body }) =>
  createKnowledge(body),
);
