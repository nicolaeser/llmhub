import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { CHAT_SEND_BODY_BYTES } from "@/lib/chat/constants";
import { sendChatMessage } from "@/lib/chat/run";
import { env } from "@/lib/env";
import { isPayloadTooLarge, readJSON } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";

export const dynamic = "force-dynamic";

export const maxDuration = 300;

async function readBody(req: Request): Promise<{ body: unknown } | { problem: Response }> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.toLowerCase().includes("json")) {
    return { problem: problemResponse(req, "UNSUPPORTED_MEDIA_TYPE", { detail: "send the body as application/json" }) };
  }
  try {
    return { body: await readJSON(req, CHAT_SEND_BODY_BYTES) };
  } catch (err) {
    return { problem: problemResponse(req, isPayloadTooLarge(err) ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON") };
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.CHAT_USE)) return problemResponse(req, "FORBIDDEN");
  const read = await readBody(req);
  if ("problem" in read) return read.problem;
  try {
    const { id } = await ctx.params;
    return await sendChatMessage(req, id, read.body);
  } catch (err) {
    return problemFromError(req, err);
  }
}
