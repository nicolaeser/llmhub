import "server-only";
import { timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import db from "@/lib/db/prisma";
import {
  appRequestCookieOptions,
  APP_REQUEST_COOKIE,
  clearedSessionCookieOptions,
  SESSION_COOKIE,
} from "@/lib/auth/cookie";
import { requireAppSession } from "@/lib/auth/guards";
import {
  providerById,
  providerForStoredLink,
  providerReady,
  readyProviderBySlug,
  readyProviders,
  resolveProvider,
  soleReadyProvider,
} from "@/lib/auth/identity-providers";
import { localSignInAccess } from "@/lib/auth/local-sign-in";
import {
  buildAuthorizationUrl,
  exchangeOidcGrant,
  fetchOidcDiscovery,
  oidcStateCookieOptions,
  signOidcState,
} from "@/lib/auth/oidc";
import { withReturnQuery } from "@/lib/auth/return-path";
import { recordSecurityEvent } from "@/lib/auth/security-events";
import { getSession } from "@/lib/auth/session";
import { APP_PLATFORMS } from "@/lib/auth/session-kind";
import { appSignIn } from "@/lib/auth/sign-in-transport";
import {
  recordSsoSession,
  sessionProvider,
  SSO_REFUSAL_ENDS_ACCESS,
  SSO_REFUSAL_ENDS_SESSION,
} from "@/lib/auth/sso-sessions";
import { signInWithSso, SsoError } from "@/lib/auth/sso-user";
import { digest, open, pkceChallenge, randomToken, seal } from "@/lib/crypto";
import { env } from "@/lib/env";
import { clientIp } from "@/lib/http/client-ip";
import { ApiProblem } from "@/lib/http/problem";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { appAccessEnabled, mobileAppSettings, roleAllowed } from "@/lib/settings/mobile-app";
import { APP_CALLBACK_URI, appAuthorizeQuerySchema } from "@/schemas/app/authorize";
import type {
  AppConfirmation,
  AppConfirmationProblem,
  AppReturnError,
  AppReturnResult,
  AppSessionGrant,
  StoredAppGrant,
} from "@/types/app-api";
import type { OidcGrant } from "@/types/auth";
import type { ProviderSettings } from "@/types/identity-providers";
import type { SessionFactor } from "@/types/security";

const REQUEST_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 60_000;
const CODE_ROW_GRACE_MS = 5 * 60_000;
const SESSION_FACTORS: readonly SessionFactor[] = ["TOTP", "RECOVERY", "PASSKEY", "SSO"];

type RequestRow = NonNullable<Awaited<ReturnType<typeof findRequest>>>;
type ConfirmingUser = { userId: string; factor: SessionFactor; grant: string | null; webSessionId: string | null };

export function appCallbackUrl(state: string, result: { code: string } | { error: AppReturnError }): string {
  const url = new URL(APP_CALLBACK_URI);
  if ("code" in result) url.searchParams.set("code", result.code);
  else url.searchParams.set("error", result.error);
  url.searchParams.set("state", state);
  return url.toString();
}

function findRequest(token: string | null | undefined) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return Promise.resolve(null);
  return db.orm.public.AppAuthorization.where({ requestHash: digest(token) }).first();
}

async function pendingRequest(token: string | null | undefined): Promise<RequestRow | null> {
  const row = await findRequest(token);
  if (!row || row.consumedAt || row.approvedAt || row.expiresAt.getTime() <= Date.now()) return null;
  return row;
}

async function cookieRequest(): Promise<RequestRow | null> {
  return pendingRequest((await cookies()).get(APP_REQUEST_COOKIE)?.value);
}

async function consume(id: string): Promise<void> {
  await db.orm.public.AppAuthorization.where({ id, consumedAt: null }).updateAndCount({ consumedAt: new Date() });
}

function clearRequestCookie(res: NextResponse): NextResponse {
  const opts = appRequestCookieOptions(0);
  res.cookies.set(opts.name, "", opts);
  return res;
}

function withRequestCookie(res: NextResponse, token: string): NextResponse {
  const opts = appRequestCookieOptions(REQUEST_TTL_MS / 1000);
  res.cookies.set(opts.name, token, opts);
  return res;
}

function problemPage(problem: AppConfirmationProblem): NextResponse {
  const url = new URL("/account/app/confirm", env.NEXT_PUBLIC_APP_URL);
  url.searchParams.set("problem", problem);
  return NextResponse.redirect(url);
}

function returnTo(state: string, result: { code: string } | { error: AppReturnError }): NextResponse {
  return clearRequestCookie(NextResponse.redirect(appCallbackUrl(state, result)));
}

async function readyProvider(id: string | null): Promise<ProviderSettings | null> {
  const provider = id ? await providerById(id) : null;
  return provider && providerReady(provider) ? provider : null;
}

async function requestedProvider(slug: string | undefined): Promise<ProviderSettings | null> {
  return slug ? readyProviderBySlug(slug) : soleReadyProvider();
}

async function appSessionProvider(sessionId: string): Promise<ProviderSettings | null> {
  const link = await db.orm.public.SsoSession.where({ sessionId }).select("providerId", "issuer").first();
  return link ? providerForStoredLink(link, await readyProviders()) : null;
}

async function oidcRedirect(
  state: string,
  silent: boolean,
  provider: ProviderSettings | null,
  requestToken?: string,
): Promise<NextResponse> {
  if (!provider) {
    if (requestToken) {
      await db.orm.public.AppAuthorization.where({ requestHash: digest(requestToken) }).deleteAndCount();
    }
    return returnTo(state, { error: "sso_unavailable" });
  }
  try {
    const resolved = resolveProvider(provider);
    const disc = await fetchOidcDiscovery(resolved.issuer);
    const signed = signOidcState({ purpose: "app", providerId: provider.id });
    const offlineAccess = resolved.rolesFromProvider || (await mobileAppSettings()).background_verification;
    const location = buildAuthorizationUrl(disc, resolved, signed, silent ? "none" : undefined, { offlineAccess });
    const res = NextResponse.redirect(location);
    const opts = oidcStateCookieOptions();
    res.cookies.set(opts.name, signed.cookie, opts);
    return requestToken ? withRequestCookie(res, requestToken) : res;
  } catch (err) {
    logger.error("app.authorize.sso_failed", errorFields(err));
    if (requestToken) {
      await db.orm.public.AppAuthorization.where({ requestHash: digest(requestToken) }).deleteAndCount();
    }
    return returnTo(state, { error: "sso_unavailable" });
  }
}

async function startRequest(raw: Record<string, string>): Promise<NextResponse> {
  const parsed = appAuthorizeQuerySchema.safeParse(raw);
  if (!parsed.success) return problemPage("invalid");
  const query = parsed.data;
  if (!(await appAccessEnabled())) return returnTo(query.state, { error: "app_access_disabled" });
  const provider = query.method === "sso" ? await requestedProvider(query.provider) : null;
  if (query.method === "sso" && !provider) return returnTo(query.state, { error: "sso_unavailable" });
  const web = await getSession();
  const token = randomToken();
  await db.orm.public.AppAuthorization.create({
    requestHash: digest(token),
    method: query.method,
    codeChallenge: query.code_challenge,
    state: query.state,
    deviceName: query.device_name,
    platform: query.platform,
    installationId: query.installation_id,
    appVersion: query.app_version,
    priorWebSessionId: web.error ? null : web.sessionId,
    providerId: provider?.id ?? null,
    expiresAt: new Date(Date.now() + REQUEST_TTL_MS),
  });
  if (query.method === "sso") return oidcRedirect(query.state, false, provider, token);
  return withRequestCookie(NextResponse.redirect(new URL("/account/app/confirm", env.NEXT_PUBLIC_APP_URL)), token);
}

async function resumeRecheck(token: string): Promise<NextResponse> {
  const row = await pendingRequest(token);
  if (!row?.sessionId) return problemPage("expired");
  if (!(await appAccessEnabled())) return returnTo(row.state, { error: "app_access_disabled" });
  return oidcRedirect(row.state, true, await appSessionProvider(row.sessionId), token);
}

async function continueWithSso(): Promise<NextResponse> {
  const row = await cookieRequest();
  if (!row || row.sessionId) return problemPage("expired");
  const provider = row.providerId
    ? await readyProvider(row.providerId)
    : ((await sessionProvider((await cookies()).get(SESSION_COOKIE)?.value)) ?? (await soleReadyProvider()));
  return oidcRedirect(row.state, false, provider);
}

export async function authorizeAppRequest(req: NextRequest): Promise<NextResponse> {
  const search = req.nextUrl.searchParams;
  try {
    if (search.has("request")) return await resumeRecheck(search.get("request") ?? "");
    if (search.get("continue") === "sso" && search.size === 1) return await continueWithSso();
    return await startRequest(Object.fromEntries(search));
  } catch (err) {
    logger.error("app.authorize.failed", errorFields(err));
    return problemPage("server");
  }
}

function refusalFor(rolesFromProvider: boolean, backgroundVerification: boolean): string {
  return !rolesFromProvider && backgroundVerification ? SSO_REFUSAL_ENDS_SESSION : SSO_REFUSAL_ENDS_ACCESS;
}

function idpRefusal(idpError: string, recheck: boolean): AppReturnError {
  if (recheck || idpError === "login_required") return "login_required";
  return idpError === "access_denied" ? "access_denied" : "sso_unavailable";
}

async function mintCode(rowId: string, data: { userId: string; factor: SessionFactor; grant: string | null }) {
  const code = randomToken();
  const now = Date.now();
  const updated = await db.orm.public.AppAuthorization.where({ id: rowId, approvedAt: null, consumedAt: null })
    .where((row) => row.expiresAt.gt(new Date(now)))
    .updateAndCount({
      ...data,
      codeHash: digest(code),
      approvedAt: new Date(now),
      codeExpiresAt: new Date(now + CODE_TTL_MS),
      expiresAt: new Date(now + CODE_TTL_MS + CODE_ROW_GRACE_MS),
    });
  return updated === 1 ? code : null;
}

async function revokeAppSession(sessionId: string, userId: string) {
  const count = await db.orm.public.Session.where({ id: sessionId, kind: "app" }).deleteAndCount();
  if (count) await recordSecurityEvent(userId, "sso", "app_session.revoked", null);
}

export async function finishAppSso(
  req: NextRequest,
  input: { code: string; nonce: string; verifier: string; idpError: string; providerId: string },
): Promise<NextResponse> {
  const row = await pendingRequest(req.cookies.get(APP_REQUEST_COOKIE)?.value);
  if (!row) return problemPage("expired");
  const recheck = row.sessionId;
  const refuse = async (error: AppReturnError) => {
    await consume(row.id);
    return returnTo(row.state, { error });
  };
  if (input.idpError || !input.code) return refuse(idpRefusal(input.idpError, Boolean(recheck)));
  if (!(await appAccessEnabled())) return refuse("app_access_disabled");
  const provider = await readyProvider(input.providerId);
  if (!provider || (row.providerId !== null && row.providerId !== provider.id)) return refuse("sso_unavailable");
  let grant: OidcGrant;
  try {
    grant = await exchangeOidcGrant({
      resolved: resolveProvider(provider),
      code: input.code,
      nonce: input.nonce,
      verifier: input.verifier,
    });
  } catch (err) {
    logger.warn("app.authorize.grant_failed", errorFields(err));
    return refuse(recheck ? "login_required" : "sso_unavailable");
  }
  const refusal = refusalFor(provider.app_roles, (await mobileAppSettings()).background_verification);
  const stored: StoredAppGrant = {
    identity: grant.identity,
    sid: grant.sid,
    refreshToken: grant.refreshToken,
    refusal,
    providerId: provider.id,
  };
  let user: { id: string; blocked: boolean };
  try {
    user = await signInWithSso(grant.identity, provider, clientIp(req.headers));
  } catch (err) {
    if (err instanceof SsoError) {
      if (recheck && row.userId) await revokeAppSession(recheck, row.userId);
      return refuse("access_denied");
    }
    throw err;
  }
  if (recheck) {
    const linked = await db.orm.public.SsoSession.where({ sessionId: recheck })
      .select("issuer", "subject", "providerId")
      .first();
    const sameProvider = linked ? (await providerForStoredLink(linked, [provider]))?.id === provider.id : false;
    const same =
      sameProvider &&
      linked?.issuer === grant.identity.issuer &&
      linked.subject === grant.identity.subject &&
      user.id === row.userId;
    if (!same || user.blocked) {
      if (row.userId) await revokeAppSession(recheck, row.userId);
      return refuse("access_denied");
    }
    const code = await mintCode(row.id, { userId: user.id, factor: "SSO", grant: seal(JSON.stringify(stored)) });
    return code ? returnTo(row.state, { code }) : problemPage("expired");
  }
  if (user.blocked) return refuse("access_denied");
  await db.orm.public.AppAuthorization.where({ id: row.id }).updateAndCount({
    userId: user.id,
    factor: "SSO",
    grant: seal(JSON.stringify(stored)),
  });
  return NextResponse.redirect(new URL("/account/app/confirm", env.NEXT_PUBLIC_APP_URL));
}

async function confirmingUser(row: RequestRow): Promise<ConfirmingUser | { redirect: string }> {
  const web = await getSession();
  const webSessionId = web.error ? null : web.sessionId;
  if (row.userId && row.factor === "SSO" && row.grant) {
    return { userId: row.userId, factor: "SSO", grant: row.grant, webSessionId };
  }
  if (row.method === "sso") return { redirect: "/account/app/authorize?continue=sso" };
  if (web.error) return { redirect: withReturnQuery("/account/login", "/account/app/confirm") };
  if (web.secondFactor === "SSO") return { redirect: "/account/app/authorize?continue=sso" };
  const factor = SESSION_FACTORS.find((value) => value === web.secondFactor);
  if (!factor) return { redirect: withReturnQuery("/account/login", "/account/app/confirm") };
  return { userId: web.user.id, factor, grant: null, webSessionId };
}

export async function loadAppConfirmation(problem: string | undefined): Promise<AppConfirmation> {
  if (problem === "invalid" || problem === "expired" || problem === "server") return { kind: "problem", problem };
  const row = await cookieRequest();
  if (!row) return { kind: "problem", problem: "expired" };
  if (!(await appAccessEnabled())) {
    await consume(row.id);
    return {
      kind: "return",
      result: { url: appCallbackUrl(row.state, { error: "app_access_disabled" }), error: true },
    };
  }
  const subject = await confirmingUser(row);
  if ("redirect" in subject) return { kind: "redirect", to: subject.redirect };
  const [user, settings] = await Promise.all([
    db.orm.public.User.where({ id: subject.userId }).select("username", "email", "blocked", "isOwner", "roleId").first(),
    mobileAppSettings(),
  ]);
  if (!user || user.blocked || !roleAllowed(settings, user)) {
    await consume(row.id);
    return { kind: "return", result: { url: appCallbackUrl(row.state, { error: "access_denied" }), error: true } };
  }
  const platform = APP_PLATFORMS.find((value) => value === row.platform) ?? "ios";
  return {
    kind: "confirm",
    account: { username: user.username, email: user.email },
    device: { name: row.deviceName, platform },
  };
}

async function endHandOffSession(row: RequestRow, webSessionId: string | null) {
  if (row.method !== "browser" || !webSessionId || webSessionId === row.priorWebSessionId) return;
  await db.orm.public.Session.where({ id: webSessionId, kind: "web" }).deleteAndCount();
  const store = await cookies();
  const cleared = clearedSessionCookieOptions();
  store.set({ ...cleared, value: "" });
}

async function clearCookie() {
  const store = await cookies();
  const opts = appRequestCookieOptions(0);
  store.set({ ...opts, value: "" });
}

export async function approveAppConfirmation(): Promise<AppReturnResult | null> {
  const row = await cookieRequest();
  if (!row) return null;
  if (!(await appAccessEnabled())) {
    await consume(row.id);
    await clearCookie();
    return { url: appCallbackUrl(row.state, { error: "app_access_disabled" }), error: true };
  }
  const subject = await confirmingUser(row);
  if ("redirect" in subject) return null;
  const [user, settings] = await Promise.all([
    db.orm.public.User.where({ id: subject.userId }).select("blocked", "isOwner", "roleId").first(),
    mobileAppSettings(),
  ]);
  if (!user || user.blocked || !roleAllowed(settings, user)) {
    await consume(row.id);
    await clearCookie();
    return { url: appCallbackUrl(row.state, { error: "access_denied" }), error: true };
  }
  const code = await mintCode(row.id, { userId: subject.userId, factor: subject.factor, grant: subject.grant });
  if (!code) return null;
  await endHandOffSession(row, subject.webSessionId);
  await clearCookie();
  return { url: appCallbackUrl(row.state, { code }), error: false };
}

export async function denyAppConfirmation(): Promise<AppReturnResult | null> {
  const row = await cookieRequest();
  if (!row) return null;
  await consume(row.id);
  await clearCookie();
  return { url: appCallbackUrl(row.state, { error: "access_denied" }), error: true };
}

function invalidGrant(): ApiProblem {
  return new ApiProblem("INVALID_GRANT");
}

function verifierMatches(challenge: string, verifier: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const expected = Buffer.from(challenge, "utf8");
  const given = Buffer.from(pkceChallenge(verifier), "utf8");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function storedGrant(value: string | null): StoredAppGrant | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(open(value)) as StoredAppGrant;
    return parsed?.identity?.issuer && parsed.identity.subject && parsed.providerId ? parsed : null;
  } catch {
    return null;
  }
}

export async function exchangeAppCode(input: {
  code: string;
  codeVerifier: string;
}): Promise<{ session: AppSessionGrant; recoveryCodesRemaining: null }> {
  const now = new Date();
  const row = await db.orm.public.AppAuthorization.where({ codeHash: digest(input.code) }).first();
  if (!row?.approvedAt || row.consumedAt || !row.codeExpiresAt || row.codeExpiresAt <= now || !row.userId) {
    throw invalidGrant();
  }
  const consumed = await db.orm.public.AppAuthorization.where({ id: row.id, consumedAt: null }).updateAndCount({
    consumedAt: now,
  });
  if (consumed !== 1) throw invalidGrant();
  if (!verifierMatches(row.codeChallenge, input.codeVerifier)) throw invalidGrant();
  const factor = SESSION_FACTORS.find((value) => value === row.factor);
  const settings = await mobileAppSettings();
  if (!factor || !settings.enabled) throw invalidGrant();
  const user = await db.orm.public.User.where({ id: row.userId })
    .select("id", "blocked", "isOwner", "roleId", "orgId", "emergencyAccess", "externalId")
    .first();
  if (!user || user.blocked || !roleAllowed(settings, user)) throw invalidGrant();
  const grant = factor === "SSO" ? storedGrant(row.grant) : null;
  if (factor === "SSO" && !grant) throw invalidGrant();
  if (factor !== "SSO") {
    try {
      await localSignInAccess(user);
    } catch {
      throw invalidGrant();
    }
  }
  const platform = APP_PLATFORMS.find((value) => value === row.platform);
  if (!platform) throw invalidGrant();
  const transport = appSignIn({
    device: { name: row.deviceName, platform, installationId: row.installationId, appVersion: row.appVersion },
  });
  await transport.startSession(user.id, factor);
  const session = transport.session();
  if (!session) throw invalidGrant();
  if (grant) {
    await recordSsoSession(
      session.id,
      { identity: grant.identity, sid: grant.sid, refreshToken: grant.refreshToken },
      grant.providerId,
      grant.refusal,
    );
  }
  return { session, recoveryCodesRemaining: null };
}

export async function startSsoRecheck(input: { codeChallenge: string; state: string }) {
  const principal = await requireAppSession();
  if (principal.secondFactor !== "SSO")
    throw new ApiProblem("FORBIDDEN", "only identity-provider app sessions are re-checked");
  const session = await db.orm.public.Session.where({ id: principal.sessionId })
    .select("deviceName", "platform", "installationId", "appVersion")
    .first();
  if (!session?.installationId) throw new ApiProblem("UNAUTHORIZED");
  const provider = await appSessionProvider(principal.sessionId);
  const token = randomToken();
  const expiresAt = new Date(Date.now() + REQUEST_TTL_MS);
  await db.orm.public.AppAuthorization.create({
    requestHash: digest(token),
    method: "sso",
    codeChallenge: input.codeChallenge,
    state: input.state,
    deviceName: session.deviceName ?? "",
    platform: session.platform ?? "",
    installationId: session.installationId,
    appVersion: session.appVersion ?? "",
    userId: principal.user.id,
    sessionId: principal.sessionId,
    providerId: provider?.id ?? null,
    expiresAt,
  });
  const url = new URL("/account/app/authorize", env.NEXT_PUBLIC_APP_URL);
  url.searchParams.set("request", token);
  return { authorizeUrl: url.toString(), expiresAt: expiresAt.toISOString() };
}
