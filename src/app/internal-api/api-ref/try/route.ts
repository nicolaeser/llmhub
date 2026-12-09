import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { isPayloadTooLarge, readJSON } from "@/lib/http/api";
import { problemFromError, problemResponse } from "@/lib/http/problem";
import { tryGatewayRequest } from "@/lib/gateway/endpoints/api-try";
import type { JsonMap } from "@/types/gateway";
import { env } from "@/lib/env";

export const maxDuration = 300;

export async function POST(req: Request) {
  if (!isSameOriginRequest(req.headers, env.NEXT_PUBLIC_APP_URL)) {
    return problemResponse(req, "FORBIDDEN", { detail: "cross-site request rejected" });
  }
  const session = await getSession();
  if (session.error) return problemResponse(req, "UNAUTHORIZED");
  if (!hasPerm(session.permissions, PERMISSIONS.PLAYGROUND_USE) || session.user.blocked) {
    return problemResponse(req, "FORBIDDEN");
  }

  let payload: JsonMap;
  try {
    payload = await readJSON<JsonMap>(req);
  } catch (err) {
    if (isPayloadTooLarge(err)) return problemResponse(req, "PAYLOAD_TOO_LARGE");
    return problemResponse(req, "INVALID_JSON");
  }

  try {
    return NextResponse.json(await tryGatewayRequest(session.user.id, payload));
  } catch (err) {
    return problemFromError(req, err);
  }
}
