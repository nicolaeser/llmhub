import { NextRequest, NextResponse } from "next/server";
import { env } from "@/lib/env";
import { SESSION_COOKIE } from "@/lib/auth/cookie";
import { readyProviderBySlug, readyProviders, resolveProvider } from "@/lib/auth/identity-providers";
import {
  buildAuthorizationUrl,
  fetchOidcDiscovery,
  oidcFailureFields,
  oidcStateCookieOptions,
  signOidcState,
} from "@/lib/auth/oidc";
import { sanitizeReturnPath, withReturnQuery } from "@/lib/auth/return-path";
import { sessionProvider } from "@/lib/auth/sso-sessions";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { ProviderSettings } from "@/types/identity-providers";

export const dynamic = "force-dynamic";

async function chosenProvider(req: NextRequest, silent: boolean): Promise<ProviderSettings | "choose" | null> {
  const slug = req.nextUrl.searchParams.get("provider")?.trim() ?? "";
  if (slug) return readyProviderBySlug(slug);
  if (silent) {
    const current = await sessionProvider(req.cookies.get(SESSION_COOKIE)?.value);
    if (current) return current;
  }
  const ready = await readyProviders();
  if (ready.length === 1) return ready[0]!;
  return ready.length ? "choose" : null;
}

export async function GET(req: NextRequest) {
  const loginError = new URL("/account/login", env.NEXT_PUBLIC_APP_URL);
  try {
    const returnPath = sanitizeReturnPath(req.nextUrl.searchParams.get("return")) ?? "";
    const silent = req.nextUrl.searchParams.get("prompt") === "none";
    const provider = await chosenProvider(req, silent);
    if (provider === "choose") {
      return NextResponse.redirect(new URL(withReturnQuery("/account/login", returnPath || null), env.NEXT_PUBLIC_APP_URL));
    }
    if (!provider) {
      loginError.searchParams.set("sso", "disabled");
      return NextResponse.redirect(loginError);
    }
    const resolved = resolveProvider(provider);
    const disc = await fetchOidcDiscovery(resolved.issuer);
    const state = signOidcState({ returnPath, purpose: silent ? "silent" : "sign_in", providerId: provider.id });
    const location = buildAuthorizationUrl(disc, resolved, state, silent ? "none" : undefined);
    const res = NextResponse.redirect(location);
    const opts = oidcStateCookieOptions();
    res.cookies.set(opts.name, state.cookie, opts);
    return res;
  } catch (err) {
    logger.error("sso.login.failed", { ...errorFields(err), ...oidcFailureFields(err) });
    loginError.searchParams.set("sso", "error");
    return NextResponse.redirect(loginError);
  }
}
