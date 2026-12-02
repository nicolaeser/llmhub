import { NextResponse } from "next/server";
import { CORS_HEADERS, preflight, publicJson } from "@/lib/oauth/http";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { protectedResourceMetadata } from "@/lib/oauth/metadata";
import { endpointScopeOfPath, resourceOfScope } from "@/lib/oauth/resource";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ path?: string[] }> }) {
  const segments = (await ctx.params).path ?? [];
  const scope = segments.length ? endpointScopeOfPath(`/${segments.map(encodeURIComponent).join("/")}`) : null;
  if (!scope) return NextResponse.json({ error: "not_found" }, { status: 404, headers: CORS_HEADERS });
  const issuer = oauthIssuer();
  return publicJson(protectedResourceMetadata(issuer, resourceOfScope(issuer, scope)));
}

export const OPTIONS = preflight;
