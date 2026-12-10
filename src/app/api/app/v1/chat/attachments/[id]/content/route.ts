import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { attachmentContent } from "@/lib/chat/attachments";
import { chatContentQuerySchema, chatParamsSchema } from "@/schemas/app/chat";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.CHAT_USE, params: chatParamsSchema, query: chatContentQuerySchema, cache: "private" },
  ({ params, query }) => attachmentContent(params.id, query.variant),
);
