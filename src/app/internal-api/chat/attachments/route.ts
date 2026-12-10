import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { uploadAttachment } from "@/lib/chat/attachments";
import { CHAT_UPLOAD_BODY_BYTES } from "@/lib/chat/constants";
import { env } from "@/lib/env";
import { isPayloadTooLarge, readForm } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

async function readUpload(req: Request): Promise<{ form: FormData } | { problem: Response }> {
  try {
    return { form: await readForm(req, CHAT_UPLOAD_BODY_BYTES) };
  } catch (err) {
    if (isPayloadTooLarge(err)) return { problem: problemResponse(req, "PAYLOAD_TOO_LARGE") };
    if (err instanceof Error && err.message === "UNSUPPORTED_MEDIA_TYPE") {
      return { problem: problemResponse(req, "UNSUPPORTED_MEDIA_TYPE", { detail: "send the body as multipart/form-data" }) };
    }
    return { problem: problemResponse(req, "BAD_REQUEST", { detail: "the multipart body could not be read" }) };
  }
}

export async function POST(req: Request) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.CHAT_USE)) return problemResponse(req, "FORBIDDEN");
  const read = await readUpload(req);
  if ("problem" in read) return read.problem;
  try {
    return NextResponse.json(await uploadAttachment(read.form));
  } catch (err) {
    return problemFromError(req, err);
  }
}
