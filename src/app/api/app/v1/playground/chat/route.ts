import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { playgroundChat } from "@/lib/gateway/access/playground-chat";
import { playgroundChatSchema } from "@/schemas/app/developer";

export const dynamic = "force-dynamic";

export const maxDuration = 300;

export const POST = appRoute(
  { permission: PERMISSIONS.PLAYGROUND_USE, body: playgroundChatSchema },
  ({ req, principal, body }) => playgroundChat(req, principal, body),
);
