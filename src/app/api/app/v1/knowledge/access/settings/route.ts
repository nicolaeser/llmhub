import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { updateKnowledgeSettings } from "@/lib/rag/knowledge";
import { knowledgeSettingsBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

const GOVERNANCE = [PERMISSIONS.KNOWLEDGE_MANAGE, PERMISSIONS.SETTINGS_MANAGE] as const;

export const PUT = appRoute({ permission: GOVERNANCE, platformOnly: true, body: knowledgeSettingsBodySchema }, ({ body }) =>
  updateKnowledgeSettings(body),
);
