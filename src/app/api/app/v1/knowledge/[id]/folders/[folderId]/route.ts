import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteKnowledgeFolder, moveKnowledgeFolder, renameKnowledgeFolder } from "@/lib/rag/knowledge";
import { folderParamsSchema, folderPatchBodySchema } from "@/schemas/app/knowledge";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: folderParamsSchema, body: folderPatchBodySchema },
  ({ params, body }) => {
    const ref = { storeId: params.id, id: params.folderId };
    return "name" in body ? renameKnowledgeFolder({ ...ref, name: body.name }) : moveKnowledgeFolder({ ...ref, parentId: body.parentId });
  },
);

export const DELETE = appRoute({ permission: PERMISSIONS.KNOWLEDGE_MANAGE, params: folderParamsSchema }, ({ params }) =>
  deleteKnowledgeFolder({ storeId: params.id, id: params.folderId }),
);
