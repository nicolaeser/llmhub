import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { stopChat } from "@/lib/chat/run";
import { chatParamsSchema } from "@/schemas/app/chat";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.CHAT_USE, params: chatParamsSchema, status: 204 },
  ({ params }) => stopChat(params.id),
);
