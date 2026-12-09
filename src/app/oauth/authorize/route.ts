import { NextResponse } from "next/server";
import { consentLocation, startAuthorization } from "@/lib/oauth/authorize";
import { requestClientKey } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const outcome = await startAuthorization(new URL(req.url).searchParams, requestClientKey(req));
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  if (outcome.kind === "redirect") return NextResponse.redirect(outcome.location, { status: 303, headers });
  const query: Record<string, string> = outcome.kind === "consent" ? { request: outcome.requestId } : { error: outcome.reason };
  return NextResponse.redirect(consentLocation(oauthIssuer(), query), { status: 303, headers });
}
