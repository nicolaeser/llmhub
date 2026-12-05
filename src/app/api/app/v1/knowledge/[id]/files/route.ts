import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { MAX_UPLOAD_BYTES } from "@/lib/http/api";
import { loadKnowledgeStore, uploadKnowledgeFile } from "@/lib/rag/knowledge";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

export const GET = appRoute({ permission: PERMISSIONS.KNOWLEDGE_READ, params: idParamsSchema }, async ({ params }) => {
  const { store, detail } = await loadKnowledgeStore(params.id, false);
  return { documents: detail.documents, creators: detail.creators, truncated: detail.truncated, store };
});

export const POST = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: idParamsSchema, form: MAX_UPLOAD_BYTES },
  ({ params, form }) => uploadKnowledgeFile(params.id, form ?? new FormData()),
);
