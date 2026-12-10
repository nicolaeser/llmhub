import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { attachmentContent } from "@/lib/chat/attachments";
import { env } from "@/lib/env";
import { fieldErrors, problemFromError, problemResponse } from "@/lib/http/problem";
import { chatAttachmentVariantSchema } from "@/schemas/chat";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.CHAT_USE)) return problemResponse(req, "FORBIDDEN");
  const query = chatAttachmentVariantSchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!query.success) {
    return problemResponse(req, "INVALID_PARAMETER", { errors: fieldErrors(query.error, "query") });
  }
  try {
    const { id } = await ctx.params;
    return await attachmentContent(id, query.data.variant, { revalidate: true, ifNoneMatch: req.headers.get("if-none-match") });
  } catch (err) {
    return problemFromError(req, err);
  }
}
