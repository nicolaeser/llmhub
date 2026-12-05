import { NextRequest, NextResponse } from "next/server";
import { clearedSessionCookieOptions, SESSION_COOKIE, sessionCookieOptions } from "@/lib/auth/cookie";
import { createSession, revokeSessionCookie } from "@/lib/auth/session";
import { finishAppSso } from "@/lib/app-api/authorization";
import { completeAppRolesCheck } from "@/lib/auth/app-roles-check";
import { providerById, providerReady, resolveProvider, soleReadyProvider } from "@/lib/auth/identity-providers";
import { OIDC_STATE_COOKIE, exchangeOidcGrant, oidcStateCookieOptions, verifyOidcState } from "@/lib/auth/oidc";
import { sanitizeReturnPath, withReturnQuery } from "@/lib/auth/return-path";
import { recordSsoSession } from "@/lib/auth/sso-sessions";
import { sessionHeldBy, signInWithSso, SsoError } from "@/lib/auth/sso-user";
import { SetupRequiredError } from "@/lib/bootstrap/operators";
import { env } from "@/lib/env";
import { clientIp } from "@/lib/http/client-ip";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";

export const dynamic = "force-dynamic";

const IDP_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function idpErrorCode(value: string): string {
  if (!value) return "";
  return IDP_ERROR_CODE.test(value) ? value : "other";
}

function clearOidcCookie(res: NextResponse) {
  const opts = oidcStateCookieOptions(0);
  res.cookies.set(opts.name, "", opts);
}

const PUBLIC_FAILURES = new Set(["owner", "domain", "conflict", "email", "no_role"]);

async function signInProvider(providerId: string) {
  const provider = providerId ? await providerById(providerId) : await soleReadyProvider();
  return provider && providerReady(provider) ? provider : null;
}

async function finishRoleCheck(input: {
  code: string;
  nonce: string;
  verifier: string;
  idpError: string;
  providerId: string;
}) {
  const result = await completeAppRolesCheck(input);
  const target = result ? "/settings?tab=sign-in" : "/account/login";
  const res = NextResponse.redirect(new URL(target, env.NEXT_PUBLIC_APP_URL));
  clearOidcCookie(res);
  return res;
}

export async function GET(req: NextRequest) {
  const loginError = new URL("/account/login", env.NEXT_PUBLIC_APP_URL);
  loginError.searchParams.set("sso", "error");
  const browserSession = req.cookies.get(SESSION_COOKIE)?.value;
  let silentReturn: string | null = null;
  let slug = "";
  const leave = async (target: URL) => {
    const res = NextResponse.redirect(target);
    clearOidcCookie(res);
    if (silentReturn !== null) {
      await revokeSessionCookie(browserSession);
      res.cookies.set({ ...clearedSessionCookieOptions(), value: "" });
    }
    return res;
  };
  const fail = () => leave(loginError);
  const reject = (reason: string, meta: Record<string, string> = {}) => {
    if (silentReturn !== null) {
      logger.info("sso.silent.fallback", { reason, ...meta });
      return leave(new URL(withReturnQuery("/account/login", silentReturn), env.NEXT_PUBLIC_APP_URL));
    }
    logger.warn("sso.callback.rejected", { reason, ...meta });
    return fail();
  };

  try {
    const idpError = idpErrorCode(req.nextUrl.searchParams.get("error") ?? "");
    const code = req.nextUrl.searchParams.get("code") ?? "";
    const state = req.nextUrl.searchParams.get("state") ?? "";
    const cookie = req.cookies.get(OIDC_STATE_COOKIE)?.value ?? "";
    const refuse = (reason: string) => (idpError ? reject("idp_error", { idpError }) : reject(reason));
    if (!state) return refuse("missing_state");
    if (!cookie) return refuse("missing_state_cookie");

    const verified = verifyOidcState({ cookie, state });
    if (!verified) return refuse("state_mismatch");
    if (verified.purpose === "role_check") {
      return finishRoleCheck({
        code,
        nonce: verified.nonce,
        verifier: verified.verifier,
        idpError,
        providerId: verified.providerId,
      });
    }
    if (verified.purpose === "app") {
      const res = await finishAppSso(req, {
        code,
        nonce: verified.nonce,
        verifier: verified.verifier,
        idpError,
        providerId: verified.providerId,
      });
      clearOidcCookie(res);
      return res;
    }
    if (verified.purpose === "silent") silentReturn = verified.returnPath;
    if (idpError) return reject("idp_error", { idpError });
    if (!code) return reject("missing_code");

    const provider = await signInProvider(verified.providerId);
    if (!provider) return reject("not_configured");
    slug = provider.slug;
    const grant = await exchangeOidcGrant({
      resolved: resolveProvider(provider),
      code,
      nonce: verified.nonce,
      verifier: verified.verifier,
    });
    if (silentReturn !== null && !(await sessionHeldBy(browserSession, grant.identity))) return reject("other_account");
    const user = await signInWithSso(grant.identity, provider, clientIp(req.headers));
    if (user.blocked) {
      loginError.searchParams.set("sso", "blocked");
      return leave(loginError);
    }

    await revokeSessionCookie(browserSession);
    const session = await createSession(user.id, "SSO", {
      ipAddress: clientIp(req.headers),
      userAgent: req.headers.get("user-agent")?.slice(0, 512) ?? null,
    });
    await recordSsoSession(session.id, grant, provider.id);
    const dest = sanitizeReturnPath(verified.returnPath) ?? "/";
    const res = NextResponse.redirect(new URL(dest, env.NEXT_PUBLIC_APP_URL));
    const opts = sessionCookieOptions(session.expiresAt);
    res.cookies.set(opts.name, session.cookie, opts);
    clearOidcCookie(res);
    return res;
  } catch (err) {
    if (err instanceof SsoError) {
      if (!PUBLIC_FAILURES.has(err.reason)) logger.warn("sso.callback.rejected", { reason: `${err.reason}_mismatch` });
      loginError.searchParams.set("sso", PUBLIC_FAILURES.has(err.reason) ? err.reason : "error");
      if (err.reason === "no_role" && slug) loginError.searchParams.set("provider", slug);
      return leave(loginError);
    }
    if (err instanceof SetupRequiredError || (err instanceof Error && err.message === "SETUP_REQUIRED")) {
      return reject("setup_required");
    }
    logger.error("sso.callback.failed", errorFields(err));
    return silentReturn === null ? fail() : reject("failed");
  }
}
