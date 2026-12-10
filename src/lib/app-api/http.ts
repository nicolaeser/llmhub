import "server-only";
import { NextResponse } from "next/server";
import type { ZodType } from "zod";
import { runAsPrincipal } from "@/lib/auth/delegation";
import { hasPerm } from "@/lib/auth/permissions";
import { assertPlatform, companyOf } from "@/lib/auth/scope";
import { authenticateAppSession, SSO_RECHECK } from "@/lib/auth/session";
import { wellFormedAppToken } from "@/lib/auth/session-kind";
import { assertRequestRate } from "@/lib/auth/throttle";
import { bearerToken, isPayloadTooLarge, readForm, readJSON } from "@/lib/http/api";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { ApiProblem, fieldErrors, problemFromError } from "@/lib/http/problem";
import { mobileAppSettings, roleAllowed } from "@/lib/settings/mobile-app";
import type {
  AppPermissionRule,
  AppRouteCache,
  AppRouteContext,
  AppRouteHandler,
  AppRouteMeta,
  AppRouteSpec,
  PublicAppRouteHandler,
  PublicAppRouteSpec,
} from "@/types/app-api";
import type { AuthenticatedSession, Permission } from "@/types/auth";

const MAX_BODY_BYTES = 1024 * 1024;
const NO_STORE = "no-store";
const CHALLENGE = 'Bearer realm="llmhub-app"';

const PRIVATE_CACHE = /(?:^|,)\s*private\s*(?:,|$)/i;

function sealed(res: Response, cache?: AppRouteCache): Response {
  const own = res.headers.get("cache-control") ?? "";
  const keep = cache === "private" && res.ok && PRIVATE_CACHE.test(own);
  if (!keep) res.headers.set("cache-control", NO_STORE);
  if (res.status === 401) res.headers.set("www-authenticate", CHALLENGE);
  return res;
}

function respond(result: unknown, status: 200 | 204 | undefined, cache?: AppRouteCache): Response {
  if (result instanceof Response) return sealed(result, cache);
  if (status === 204) return sealed(new NextResponse(null, { status: 204 }));
  return sealed(NextResponse.json({ data: result ?? null }));
}

function failure(req: Request, err: unknown): Response {
  return sealed(problemFromError(req, err));
}

async function parseForm(req: Request, maxBytes: number | undefined): Promise<FormData | null> {
  if (maxBytes === undefined) return null;
  try {
    return await readForm(req, maxBytes);
  } catch (err) {
    if (isPayloadTooLarge(err)) throw new ApiProblem("PAYLOAD_TOO_LARGE");
    if (err instanceof Error && err.message === "UNSUPPORTED_MEDIA_TYPE") {
      throw new ApiProblem("UNSUPPORTED_MEDIA_TYPE", "send the body as multipart/form-data");
    }
    throw new ApiProblem("BAD_REQUEST", "the multipart body could not be read");
  }
}

async function parseBody<B>(req: Request, schema: ZodType<B> | undefined): Promise<B> {
  if (!schema) return undefined as B;
  const type = req.headers.get("content-type") ?? "";
  if (type && !type.toLowerCase().includes("json")) {
    throw new ApiProblem("UNSUPPORTED_MEDIA_TYPE", "send the body as application/json");
  }
  let raw: unknown;
  try {
    raw = await readJSON(req, MAX_BODY_BYTES);
  } catch (err) {
    if (isPayloadTooLarge(err)) throw new ApiProblem("PAYLOAD_TOO_LARGE");
    throw new ApiProblem("INVALID_JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}

function parseQuery<Q>(req: Request, schema: ZodType<Q> | undefined): Q {
  const params = new URL(req.url).searchParams;
  if (!schema) {
    if ([...params.keys()].length) throw new ApiProblem("INVALID_PARAMETER", "this endpoint takes no query parameters");
    return undefined as Q;
  }
  const parsed = schema.safeParse(Object.fromEntries(params.entries()));
  if (!parsed.success) {
    throw new ApiProblem("INVALID_PARAMETER", "one or more query parameters are invalid", {
      errors: fieldErrors(parsed.error, "query"),
    });
  }
  return parsed.data;
}

async function parseParams<P>(ctx: AppRouteContext<unknown> | undefined, schema: ZodType<P> | undefined): Promise<P> {
  const raw = ctx ? await ctx.params : {};
  if (!schema) return raw as P;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiProblem("NOT_FOUND");
  return parsed.data;
}

function assertGranted(principal: AuthenticatedSession, permission: AppPermissionRule) {
  if (permission === null) return;
  if (typeof permission === "object" && "anyOf" in permission) {
    const holds = (list: readonly Permission[] | undefined) =>
      (list ?? []).some((entry) => hasPerm(principal.permissions, entry));
    const company = companyOf(principal);
    if (holds(permission.anyOf)) return;
    if (!company && holds(permission.platformAnyOf)) return;
    if (company && holds(permission.companyAnyOf)) return;
    throw new ApiProblem("FORBIDDEN", "this account lacks the permission this endpoint needs in its current view");
  }
  const needed: readonly Permission[] = Array.isArray(permission) ? permission : [permission];
  const missing = needed.find((entry) => !hasPerm(principal.permissions, entry));
  if (missing) throw new ApiProblem("FORBIDDEN", `this account needs the ${missing} permission`);
}

async function appPrincipal(req: Request, allowRecheck = false, anyRole = false): Promise<AuthenticatedSession> {
  if (!wellFormedAppToken(bearerToken(req))) {
    throw new ApiProblem("UNAUTHORIZED", "send Authorization: Bearer with an app session token");
  }
  const settings = await mobileAppSettings();
  if (!settings.enabled) throw new ApiProblem("APP_ACCESS_DISABLED");
  const session = await authenticateAppSession(req, { allowRecheck });
  if (session.error) {
    throw new ApiProblem(session.message === SSO_RECHECK ? "SSO_RECHECK" : "UNAUTHORIZED");
  }
  if (!anyRole && !roleAllowed(settings, { isOwner: session.isOwner, roleId: session.user.roleId })) {
    throw new ApiProblem("APP_NOT_ALLOWED");
  }
  return session;
}

function bodyKind(spec: { body?: unknown; form?: number }): AppRouteMeta["body"] {
  if (spec.form !== undefined) return "multipart";
  return spec.body ? "json" : null;
}

export function appRoute<B = undefined, Q = undefined, P = Record<string, string>>(
  spec: AppRouteSpec<B, Q, P>,
  handler: AppRouteHandler<B, Q, P>,
) {
  const route = async (req: Request, ctx?: AppRouteContext<unknown>): Promise<Response> => {
    try {
      const principal = await appPrincipal(req, spec.allowRecheck === true, spec.anyRole === true);
      assertGranted(principal, spec.permission);
      if (spec.platformOnly) assertPlatform(principal);
      const params = await parseParams(ctx, spec.params);
      const query = parseQuery(req, spec.query);
      const form = await parseForm(req, spec.form);
      const body = await parseBody(req, spec.body);
      const result = await runAsPrincipal(principal, () => handler({ req, principal, params, query, body, form }));
      return respond(result, spec.status, spec.cache);
    } catch (err) {
      return failure(req, err);
    }
  };
  const meta: AppRouteMeta = {
    public: false,
    permission: spec.permission,
    platformOnly: spec.platformOnly ?? false,
    stepUp: spec.stepUp ?? false,
    body: bodyKind(spec),
    query: Boolean(spec.query),
  };
  return Object.assign(route, { meta });
}

export type AppRouteDeprecation = { since: Date; sunset: Date; successor: string };

export function deprecatedAppRoute<R extends (req: Request, ctx?: AppRouteContext<unknown>) => Promise<Response>>(
  route: R & { meta: AppRouteMeta },
  notice: AppRouteDeprecation,
) {
  const deprecated = async (req: Request, ctx?: AppRouteContext<unknown>): Promise<Response> => {
    const res = await route(req, ctx);
    res.headers.set("deprecation", `@${Math.floor(notice.since.getTime() / 1000)}`);
    res.headers.set("sunset", notice.sunset.toUTCString());
    res.headers.append("link", `<${notice.successor}>; rel="successor-version"`);
    return res;
  };
  return Object.assign(deprecated, { meta: route.meta });
}

export function publicAppRoute<B = undefined>(spec: PublicAppRouteSpec<B>, handler: PublicAppRouteHandler<B>) {
  const meta: AppRouteMeta = {
    public: true,
    permission: null,
    platformOnly: false,
    stepUp: false,
    body: bodyKind(spec),
    query: false,
  };
  const route = async (req: Request): Promise<Response> => {
    try {
      if (!spec.allowDisabled && !(await mobileAppSettings()).enabled) throw new ApiProblem("APP_ACCESS_DISABLED");
      if (spec.rate) {
        const client = clientBucket(clientIp(req.headers));
        await assertRequestRate(`app:${spec.rate.name}:${client}`, spec.rate.limit, spec.rate.windowMs);
      }
      parseQuery(req, undefined);
      const body = await parseBody(req, spec.body);
      return respond(await handler({ req, body }), spec.status);
    } catch (err) {
      return failure(req, err);
    }
  };
  return Object.assign(route, { meta });
}
