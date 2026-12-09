import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadKnowledgeAccess } from "@/lib/rag/knowledge";

export const dynamic = "force-dynamic";

const GOVERNANCE = [PERMISSIONS.KNOWLEDGE_MANAGE, PERMISSIONS.SETTINGS_MANAGE] as const;

export const GET = appRoute({ permission: GOVERNANCE, platformOnly: true }, () => loadKnowledgeAccess());
