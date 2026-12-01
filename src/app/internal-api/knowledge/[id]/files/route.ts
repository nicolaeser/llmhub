import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { env } from "@/lib/env";
import { assertContentLength, MAX_UPLOAD_BYTES } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { sessionKnowledgeAccess } from "@/lib/rag/access";
import { uploadConsoleFile } from "@/lib/rag/console";

export const maxDuration = 120;

const MAX_FOLDER_ID = 200;

function folderOf(value: FormDataEntryValue | null): string | null {
  return typeof value === "string" && value && value.length <= MAX_FOLDER_ID ? value : null;
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE)) return problemResponse(req, "FORBIDDEN");
  try {
    if (!(await sessionKnowledgeAccess(session)).enabled) return problemResponse(req, "KNOWLEDGE_DISABLED");
    assertContentLength(req, MAX_UPLOAD_BYTES);
    const { id } = await ctx.params;
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.size) {
      return problemResponse(req, "VALIDATION", { detail: "file is required" });
    }
    if (file.size > MAX_UPLOAD_BYTES) return problemResponse(req, "PAYLOAD_TOO_LARGE");
    const result = await uploadConsoleFile(session, id, {
      filename: file.name || "upload.bin",
      contentType: file.type,
      payload: new Uint8Array(await file.arrayBuffer()),
      folderId: folderOf(form.get("folderId")),
    });
    return NextResponse.json(result);
  } catch (err) {
    return problemFromError(req, err);
  }
}
