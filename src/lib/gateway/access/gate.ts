import "server-only";
import { bearerToken, isPayloadTooLarge, readJSON } from "@/lib/http/api";
import { clientIp, ipAllowed } from "@/lib/http/client-ip";
import { outboundBlocked } from "@/lib/http/outbound-guard";
import { DRAIN_RETRY_SECONDS, isDraining } from "@/lib/http/drain";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { defaultEntityIds } from "@/lib/gateway/safety/pii";
import { redactRequestBody } from "@/lib/gateway/safety/pii-detector";
import { bindPiiVault, PiiVault } from "@/lib/gateway/safety/pii-vault";
import { outputGuard, screenRequest } from "@/lib/gateway/safety/guardrails";
import { alertPiiBlocked, alertUpstreamFailure } from "@/lib/alerts/notify";
import { requestEnterprise, resolvePolicies } from "@/lib/settings/enterprise";
import { isTrackedRequest, setRequestLivePolicy } from "@/lib/gateway/request-logs/request-activity";
import { contentSkip } from "@/lib/gateway/request-logs/request-log";
import { assertBudget, assertRate, recordUsageOrLog } from "@/lib/gateway/billing/billing";
import { capRequestCost, maxCostHeader } from "@/lib/gateway/billing/cost-cap";
import { bodyLabels, headerLabels, mergeLabels } from "@/lib/gateway/billing/request-labels";
import { asRecord, newRequestId, routerGateError } from "@/lib/gateway/core";
import {
  anthropicErrorBody,
  CLIENT_RETRY_MAX_SECONDS,
  connectionFailureReason,
  GateError,
  isConnectionFailure,
  openAIErrorBody,
  upstreamBlockedError,
  usageLimitReset,
} from "@/lib/gateway/errors";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { aliasChain, servedOnlyInternally } from "@/lib/gateway/routing/runtime";
import { accessOpen, endpointAllowed, kindAllowsEndpoint } from "@/lib/gateway/access/key-restrictions";
import { longestPause } from "@/lib/keys/pause";
import { gatewayPath } from "@/lib/gateway/api-paths";
import { cleanModelName, modelLabel, routeOf } from "@/lib/gateway/routing/route-pool";
import { requestClient } from "@/lib/gateway/request-logs/request-session";
import { NextResponse } from "next/server";
import type { JsonMap, Principal } from "@/types/gateway";
import type { PublicPool } from "@/types/routing";
import type { OutputGuard } from "@/types/guardrails";
import type { PauseScope } from "@/types/structure";

export function toGateError(err: unknown): GateError {
  if (err instanceof GateError) return err;
  const routed = routerGateError(err);
  if (routed) return routed;
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError") {
    return new GateError(504, "upstream_timeout", "upstream request timed out");
  }
  if (outboundBlocked(err)) return upstreamBlockedError();
  if (isConnectionFailure(err)) {
    return new GateError(502, "upstream_error", "upstream request failed");
  }
  if (isPayloadTooLarge(err)) {
    return new GateError(413, "payload_too_large", "request body is too large");
  }
  return new GateError(500, "internal_error", "internal server error");
}

export function wantsAnthropicErrors(req: Request): boolean {
  return gatewayPath(new URL(req.url).pathname).startsWith("/v1/messages") || req.headers.has("anthropic-version");
}

function upstreamRetryHint(gate: GateError): Record<string, string> {
  return gate.upstreamShouldRetry === null ? {} : { "x-should-retry": String(gate.upstreamShouldRetry) };
}

export function retryHeaders(gate: GateError, now = Date.now()): Record<string, string> {
  if (gate.requestScoped) return { "x-should-retry": "false" };
  if (gate.retryAt === null || (gate.status !== 429 && gate.status < 500)) return upstreamRetryHint(gate);
  const seconds = Math.max(1, Math.ceil((gate.retryAt - now) / 1000));
  return {
    "retry-after": String(seconds),
    "x-should-retry": seconds > CLIENT_RETRY_MAX_SECONDS ? "false" : "true",
  };
}

export function usageLimitHeaders(gate: GateError, anthropic: boolean, now = Date.now()): Record<string, string> {
  const resetsAt = usageLimitReset(gate, now);
  if (resetsAt === null) return {};
  if (anthropic) {
    return {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(resetsAt),
      "anthropic-ratelimit-unified-overage-disabled-reason": "unknown",
    };
  }
  return { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-at": String(resetsAt) };
}

export function restartingError(now = Date.now()): GateError {
  return new GateError(
    503,
    "server_restarting",
    `the gateway is restarting; retry in ${DRAIN_RETRY_SECONDS} seconds`,
    { retryAt: now + DRAIN_RETRY_SECONDS * 1000 },
  );
}

export function allowServing(): void {
  if (isDraining()) throw restartingError();
}

export function gateResponse(err: unknown, req: Request): NextResponse {
  void alertUpstreamFailure(err);
  const gate = toGateError(err);
  const requestId = newRequestId();
  const upstreamId = gate.upstreamRequestId;
  if (gate.status >= 500 && gate.code !== "server_restarting") {
    const cause = connectionFailureReason(err);
    logger.error("gateway.error", {
      requestId,
      code: gate.code,
      ...(upstreamId ? { upstreamRequestId: upstreamId } : {}),
      ...errorFields(err),
      ...(cause ? { errCause: cause } : {}),
    });
  }
  const now = Date.now();
  const retry = retryHeaders(gate, now);
  if (wantsAnthropicErrors(req)) {
    return NextResponse.json(anthropicErrorBody(gate.status, gate.message, upstreamId ?? requestId, gate.details), {
      status: gate.status,
      headers: {
        "request-id": upstreamId ?? requestId,
        "x-request-id": requestId,
        ...retry,
        ...usageLimitHeaders(gate, true, now),
      },
    });
  }
  return NextResponse.json(openAIErrorBody(gate, now), {
    status: gate.status,
    headers: { "x-request-id": requestId, ...retry, ...usageLimitHeaders(gate, false, now) },
  });
}

export function requestPath(req: Request): string {
  return URL.canParse(req.url) ? new URL(req.url).pathname : "";
}

export function withTrace(principal: Principal, endpoint: string): Principal {
  return {
    ...principal,
    trace: {
      endpoint,
      piiMode: "",
      piiInput: new Set(),
      piiOutput: new Set(),
      guardInput: new Set(),
      guardOutput: new Set(),
      guardBlocked: false,
      ...(principal.trace?.labels ? { labels: principal.trace.labels } : {}),
    },
  };
}

export async function gateRequest(req: Request, pool: PublicPool = "api"): Promise<Principal> {
  allowServing();
  return admitRequest(req, await authenticateBearer(bearerToken(req), pool, requestPath(req)), pool);
}

export async function admitRequest(req: Request, authenticated: Principal, pool: PublicPool): Promise<Principal> {
  const path = requestPath(req);
  const principal = { ...withTrace(authenticated, path), pool, client: requestClient(req.headers) };
  if (principal.trace) principal.trace.labels = headerLabels(req.headers);
  if (principal.key?.allowed_ips.length && !ipAllowed(principal.key.allowed_ips, clientIp(req.headers))) {
    throw new GateError(403, "ip_not_allowed", "ip not allowed for this key");
  }
  allowUnpaused(principal);
  allowKeyKind(principal, gatewayPath(path), pool);
  allowEndpoint(principal, gatewayPath(path));
  allowAccessTime(principal, new Date());
  await admit(principal, maxCostHeader(req.headers));
  return principal;
}

const PAUSED_SUBJECT: Record<PauseScope, string> = {
  key: "this key",
  member: "this key's person",
  project: "this key's project",
  team: "this key's department",
  org: "this key's company",
};

export function allowUnpaused(principal: Principal): void {
  const key = principal.key;
  if (!key) return;
  const own = key.paused ? { scope: "key" as const, until: key.paused_until } : null;
  const pause = longestPause([own, principal.scopePause]);
  if (!pause) return;
  const subject = PAUSED_SUBJECT[pause.scope];
  throw new GateError(403, "key_paused", pause.until ? `${subject} is paused until ${pause.until}` : `${subject} is paused`);
}

export function allowKeyKind(principal: Principal, path: string, pool: PublicPool): void {
  const key = principal.key;
  if (!key) return;
  if (key.kind === "api" || (pool === "api" && !principal.connect && kindAllowsEndpoint(key.kind, path))) return;
  throw new GateError(403, "endpoint_not_allowed", "this token only works on the MCP endpoints");
}

export function allowEndpoint(principal: Principal, path: string, param?: string): void {
  if (principal.key && !endpointAllowed(principal.key.allowed_endpoints, path)) {
    throw new GateError(403, "endpoint_not_allowed", "endpoint not allowed for this key", { param });
  }
}

export function allowAccessTime(principal: Principal, at: Date): void {
  const key = principal.key;
  if (key && !accessOpen(key.access_windows, key.access_time_zone, at)) {
    throw new GateError(403, "outside_access_window", "this key is outside its allowed time windows");
  }
}

export async function admit(principal: Principal, maxCost: number | null = null): Promise<void> {
  const budget = await assertBudget(principal);
  await assertRate(principal);
  capRequestCost(principal, budget, maxCost);
}

export function modelPermitted(principal: Principal, model: string): boolean {
  const allowed = principal.models;
  if (!allowed.length && !principal.key?.templates.length) return true;
  return allowed.includes("*") || allowed.includes(modelAlias(routeOf(model, principal.pool ?? "api").alias));
}

export async function featureModelPermitted(principal: Principal, model: string): Promise<boolean> {
  if (modelPermitted(principal, model)) return true;
  return !principal.dataRules && (await servedOnlyInternally(model));
}

export function allowModel(principal: Principal, model: string, requested?: string): void {
  if (!model) {
    throw new GateError(400, "missing_required_parameter", "model is required", { param: "model" });
  }
  if (!modelPermitted(principal, model)) {
    const label = modelLabel(model, requested ?? principal.trace?.requestedModel);
    throw new GateError(
      403,
      "model_access_denied",
      label ? `model ${label} is not allowed for this key` : "model is not allowed for this key",
      { param: "model" },
    );
  }
}

export function modelChain(principal: Principal, model: string, body: JsonMap): string[] {
  const aliases = aliasChain(model, body);
  for (const [index, alias] of aliases.entries()) {
    if (modelPermitted(principal, alias)) continue;
    if (index === 0) allowModel(principal, alias);
    const requested = principal.trace?.requestedFallbacks?.get(cleanModelName(alias));
    const label = modelLabel(alias, requested);
    throw new GateError(
      403,
      "model_access_denied",
      label ? `fallback model ${label} is not allowed for this key` : "fallback model is not allowed for this key",
      { param: "model" },
    );
  }
  return aliases;
}

async function rejectRequest(principal: Principal, body: JsonMap, error: GateError, outcome: string): Promise<never> {
  await recordUsageOrLog({
    principal,
    model: modelOf(body),
    status: error.status,
    outcome,
    latencyMs: 0,
    tag: spendTag(body),
    error,
  });
  throw error;
}

export async function applyGuardrails(
  body: JsonMap,
  principal: Principal,
): Promise<{ body: JsonMap; output: OutputGuard | null }> {
  const trace = principal.trace;
  if (trace) {
    trace.request = body;
    trace.labels = mergeLabels(trace.labels, bodyLabels(body));
  }
  const [{ pii, guardrails }, enterprise] = await Promise.all([resolvePolicies(principal), requestEnterprise(principal)]);
  if (isTrackedRequest(trace)) {
    const skip = await contentSkip(principal, enterprise);
    const livePii = pii.enabled ? (pii.entities.length ? pii.entities : defaultEntityIds()) : null;
    setRequestLivePolicy(trace, { allowed: !skip, piiEntities: livePii });
  }
  const screened = screenRequest(body, guardrails, trace?.guardInput ?? new Set());
  if (trace) trace.request = screened.body;
  if (screened.blocked) {
    if (trace) trace.guardBlocked = true;
    await rejectRequest(
      principal,
      body,
      new GateError(400, "guardrail_blocked", "request blocked by guardrail policy"),
      "guardrail_blocked",
    );
  }
  if (!pii.enabled) return { body: screened.body, output: outputGuard(guardrails, null) };
  const entities = pii.entities.length ? pii.entities : defaultEntityIds();
  const found = new Set<string>();
  const sessionFound = new Set<string>();
  const vault = pii.mode === "restore" ? new PiiVault() : null;
  let redacted: JsonMap;
  try {
    redacted = await redactRequestBody(screened.body, pii, found, vault, sessionFound);
  } catch (err) {
    if (!(err instanceof GateError)) throw err;
    return rejectRequest(principal, body, err, "pii_blocked");
  }
  if (trace) {
    trace.request = redacted;
    trace.piiMode = pii.mode;
    if (vault) bindPiiVault(trace, vault);
    for (const id of [...found, ...sessionFound]) trace.piiInput.add(id);
  }
  if (pii.mode === "block" && found.size) {
    void alertPiiBlocked(principal, found);
    await rejectRequest(
      principal,
      body,
      new GateError(400, "pii_blocked", "request blocked by PII policy"),
      "pii_blocked",
    );
  }
  const flagOnly = pii.mode === "flag";
  return {
    body: flagOnly ? screened.body : redacted,
    output: outputGuard(guardrails, pii.output ? entities : null, flagOnly),
  };
}

export async function readBody(req: Request): Promise<JsonMap> {
  try {
    const json = await readJSON<unknown>(req);
    if (!json || typeof json !== "object" || Array.isArray(json)) return {};
    return json as JsonMap;
  } catch (err) {
    if (isPayloadTooLarge(err)) {
      throw new GateError(413, "payload_too_large", "request body is too large");
    }
    throw new GateError(400, "invalid_json", "request body must be JSON");
  }
}

const REQUESTED_MODEL_LIMIT = 200;

export function modelOf(body: JsonMap, fallback = ""): string {
  return typeof body.model === "string" ? modelAlias(body.model) : fallback;
}

function fallbackEntries(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) fallbackEntries(item, out);
    return;
  }
  const rec = asRecord(value);
  if (typeof rec?.model === "string") out.push(rec.model);
}

export function noteRequestedFallbacks(principal: Principal | undefined, raw: JsonMap, resolved: JsonMap): void {
  if (!principal?.trace || (!("fallbacks" in raw) && !("fallback" in raw))) return;
  const before: string[] = [];
  const after: string[] = [];
  fallbackEntries(raw.fallbacks, before);
  fallbackEntries(raw.fallback, before);
  fallbackEntries(resolved.fallbacks, after);
  fallbackEntries(resolved.fallback, after);
  if (!before.length || before.length !== after.length) return;
  const map = new Map<string, string>();
  for (let i = 0; i < before.length; i++) {
    const requested = cleanModelName(before[i]);
    const canonical = cleanModelName(after[i]);
    if (requested && canonical && requested !== canonical && !map.has(canonical)) {
      map.set(canonical, requested);
    }
  }
  if (map.size) principal.trace.requestedFallbacks = map;
}

export function noteRequestedModel(principal: Principal | undefined, raw: JsonMap | string): string {
  const requested = (typeof raw === "string" ? modelAlias(raw) : modelOf(raw)).slice(0, REQUESTED_MODEL_LIMIT);
  if (requested && principal?.trace && !principal.trace.requestedModel) {
    principal.trace.requestedModel = requested;
  }
  return requested;
}

export function spendTag(body: JsonMap): string {
  if (Array.isArray(body.tags) && typeof body.tags[0] === "string") return body.tags[0];
  const meta = asRecord(body.metadata);
  if (typeof meta?.tag === "string") return meta.tag;
  if (typeof body.tag === "string") return body.tag;
  if (typeof body.user === "string") return body.user;
  return "";
}
