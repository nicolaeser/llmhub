import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { env } from "@/lib/env";
import { readJSON } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { playgroundChat } from "@/lib/gateway/access/playground-chat";
import type { JsonMap } from "@/types/gateway";

export const maxDuration = 300;

export async function POST(req: Request) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.PLAYGROUND_USE)) {
    return problemResponse(req, "FORBIDDEN");
  }
  try {
    return await playgroundChat(req, session, await readJSON<JsonMap>(req));
  } catch (err) {
    return problemFromError(req, err);
  }
}
