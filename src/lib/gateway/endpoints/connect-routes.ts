import "server-only";
import { NextResponse } from "next/server";
import db from "@/lib/db/prisma";
import { CONNECT_MAX_CEILING, CONNECT_PROTOCOL } from "@/lib/connect/protocol";
import { claimConnectShare } from "@/lib/connect/share-claim";
import { connectState, noteConnectPeer } from "@/lib/connect/share-state";
import { authenticateConnect, gateConnectRequest } from "@/lib/gateway/access/connect-gate";
import { allowServing, modelPermitted } from "@/lib/gateway/access/gate";
import { bearerToken } from "@/lib/http/api";
import { dispatchChat, streamChat } from "@/lib/gateway/dispatch/chat";
import { countTokensRoute } from "@/lib/gateway/endpoints/count-tokens-route";
import { messagesRoute } from "@/lib/gateway/endpoints/messages-route";
import { gatewayRoute, screenModelRequest } from "@/lib/gateway/endpoints/pipeline";
import { systemOneRoute } from "@/lib/gateway/endpoints/systemone-route";
import { GateError } from "@/lib/gateway/errors";
import { ceilingReset } from "@/lib/gateway/routing/quota";
import { restoreClientChatStream, restoreClientJson } from "@/lib/gateway/safety/restore-client";
import { hydrateLimits } from "@/lib/gateway/upstreams/limit-store";
import { limitsSnapshot } from "@/lib/gateway/upstreams/subscription-limits";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { ConnectScope } from "@/types/connect";
import { CONNECT_MODEL_ID_MAX } from "@/schemas/connect";
import type { GatedRequest, JsonMap, ScreenOptions } from "@/types/gateway";

const ROUTE_TTL_MS = 15_000;
const MAX_CACHED_ROUTES = 2_000;
const PREMIUM_STRATEGIES = new Set(["fast", "priority"]);

const routes = new Map<string, { at: number; aliases: string[] }>();

export function forgetConnectRoutes(): void {
  routes.clear();
}

function byPlainStrategy(a: { groupAlias: string; premium: boolean }, b: { groupAlias: string; premium: boolean }): number {
  return Number(a.premium) - Number(b.premium) || a.groupAlias.localeCompare(b.groupAlias);
}

async function servingAliases(accountId: string, model: string, now = Date.now()): Promise<string[]> {
  const key = `${accountId}\n${model}`;
  const cached = routes.get(key);
  if (cached && now - cached.at < ROUTE_TTL_MS) return cached.aliases;
  const rows = await db.orm.public.Deployment.select("groupAlias")
    .include("group", (group) => group.select("strategy"))
    .where({ providerId: accountId, model })
    .where((route) => route.group.some((group) => group.enabled.eq(true)))
    .all();
  const ranked = rows
    .map((row) => ({ groupAlias: row.groupAlias, premium: PREMIUM_STRATEGIES.has(row.group?.strategy ?? "") }))
    .sort(byPlainStrategy);
  const aliases = [...new Set(ranked.map((row) => row.groupAlias))];
  if (!aliases.length) return aliases;
  if (routes.size >= MAX_CACHED_ROUTES) routes.clear();
  routes.set(key, { at: now, aliases });
  return aliases;
}

async function allowWithinCeiling(scope: ConnectScope, model: string, now = Date.now()): Promise<void> {
  if (scope.pool === "api" || scope.usageCeiling >= CONNECT_MAX_CEILING) return;
  await hydrateLimits([scope.accountId], now);
  const reset = ceilingReset(limitsSnapshot(scope.accountId), model, scope.usageCeiling, now);
  if (reset === undefined) return;
  const share = "the shared account has reached the usage share its owner allows";
  throw new GateError(
    429,
    "rate_limit_exceeded",
    reset === null ? share : `${share}; it is available again at ${new Date(reset).toISOString()}`,
    { retryAt: reset },
  );
}

export async function connectRequest({ principal, raw }: GatedRequest): Promise<GatedRequest> {
  const scope = principal.connect;
  if (!scope) throw new GateError(403, "permission_denied", "this endpoint serves connected hubs only");
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model) throw new GateError(400, "missing_required_parameter", "model is required", { param: "model" });
  const aliases = model.length <= CONNECT_MODEL_ID_MAX ? await servingAliases(scope.accountId, model) : [];
  if (!aliases.length) {
    throw new GateError(404, "model_not_found", "the shared account does not serve this model", { param: "model" });
  }
  const alias = aliases.find((candidate) => modelPermitted(principal, candidate));
  if (!alias) throw new GateError(403, "model_access_denied", "model not allowed for this connect share", { param: "model" });
  await allowWithinCeiling(scope, model);
  const body: JsonMap = { ...raw, model: alias };
  delete body.fallbacks;
  delete body.fallback;
  return { principal: { ...principal, connect: { ...scope, model } }, raw: body };
}

const CONNECT_SCREEN: ScreenOptions = { pool: "subscription", gate: gateConnectRequest, prepare: connectRequest };

export const connectClaimRoute = gatewayRoute(async (req) => {
  allowServing();
  const secret = await claimConnectShare(bearerToken(req), req.headers);
  return NextResponse.json({ protocol: CONNECT_PROTOCOL, secret }, { headers: { "cache-control": "no-store" } });
});

export const connectStateRoute = gatewayRoute(async (req) => {
  const { share, principal } = await authenticateConnect(req);
  await noteConnectPeer(share.id, req.headers).catch((err: unknown) => {
    logger.warn("connect.peer_note_failed", { share: share.id, ...errorFields(err) });
  });
  return NextResponse.json(await connectState(share, principal), { headers: { "cache-control": "no-store" } });
});

export const connectChatRoute = gatewayRoute(async (req) => {
  const { principal, model, clean, output } = await screenModelRequest(req, CONNECT_SCREEN);
  const input = { principal, model, body: clean, aliases: [model], outputGuard: output };
  if (clean.stream === true) return restoreClientChatStream(principal.trace, await streamChat({ ...input, req }));
  return NextResponse.json(restoreClientJson(principal.trace, (await dispatchChat(input)).json));
});

export const connectMessagesRoute = messagesRoute("subscription", { screen: CONNECT_SCREEN, mcp: false });

export const connectCountTokensRoute = countTokensRoute("subscription", { screen: CONNECT_SCREEN });

export const connectSystemOneRoute = systemOneRoute({
  gate: async (req) => {
    const principal = await gateConnectRequest(req);
    if (principal.connect?.pool !== "api") {
      throw new GateError(400, "unsupported_endpoint", "System One requires a shared API provider");
    }
    return principal;
  },
  prepare: connectRequest,
});
