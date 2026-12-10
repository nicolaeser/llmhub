import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { sendChatMessage } from "@/lib/chat/run";
import { chatParamsSchema, chatSendBodySchema } from "@/schemas/app/chat";

export const dynamic = "force-dynamic";

export const maxDuration = 300;

export const POST = appRoute(
  { permission: PERMISSIONS.CHAT_USE, params: chatParamsSchema, body: chatSendBodySchema },
  ({ req, params, body }) => sendChatMessage(req, params.id, body),
);
