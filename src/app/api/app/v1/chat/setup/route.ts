import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadChatSetup } from "@/lib/chat/setup";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.CHAT_USE }, () => loadChatSetup());
