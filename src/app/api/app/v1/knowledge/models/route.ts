import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { listKnowledgeModels } from "@/lib/rag/knowledge";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE }, () => listKnowledgeModels());
