import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { updateKnowledgePolicy } from "@/lib/rag/knowledge";
import { knowledgePolicyBodySchema, orgParamsSchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

const GOVERNANCE = [PERMISSIONS.KNOWLEDGE_MANAGE, PERMISSIONS.SETTINGS_MANAGE] as const;

export const PUT = appRoute(
  { permission: GOVERNANCE, platformOnly: true, params: orgParamsSchema, body: knowledgePolicyBodySchema },
  ({ params, body }) => updateKnowledgePolicy({ ...body, orgId: params.orgId }),
);
