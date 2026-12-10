import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteConversation, getConversation, updateConversation } from "@/lib/chat/conversations";
import { chatParamsSchema, chatPatchBodySchema } from "@/schemas/app/chat";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.CHAT_USE, params: chatParamsSchema }, ({ params }) =>
  getConversation(params.id),
);

export const PATCH = appRoute(
  { permission: PERMISSIONS.CHAT_USE, params: chatParamsSchema, body: chatPatchBodySchema },
  ({ params, body }) => updateConversation(params.id, body),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.CHAT_USE, params: chatParamsSchema, status: 204 },
  ({ params }) => deleteConversation(params.id),
);
