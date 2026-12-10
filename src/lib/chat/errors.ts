import "server-only";
import { ZodError } from "zod";
import { AuthError } from "@/lib/auth/errors";
import { toGateError } from "@/lib/gateway/access/gate";
import { isRouterError } from "@/lib/gateway/core";
import { upstreamWords } from "@/lib/gateway/dispatch/upstream";
import { GateError } from "@/lib/gateway/errors";
import { contextOverflow } from "@/lib/gateway/routing/context-window";
import { isActionCode } from "@/lib/http/action-result";
import { ApiProblem } from "@/lib/http/problem";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { CHAT_ERRORS, type ChatErrorCode } from "@/lib/chat/error-codes";
import type { GatewayErrorCode } from "@/types/errors";
import type { LogMeta } from "@/types/logging";

const HUB_CODES: Readonly<Record<string, ChatErrorCode>> = {
  budget_exceeded: "BUDGET_EXCEEDED",
  rate_limit_exceeded: "RATE_LIMIT_EXCEEDED",
  concurrency_limit_exceeded: "CONCURRENCY_LIMIT_EXCEEDED",
  model_access_denied: "MODEL_ACCESS_DENIED",
  guardrail_blocked: "GUARDRAIL_BLOCKED",
  pii_blocked: "PII_BLOCKED",
  pii_detector_unavailable: "PII_DETECTOR_UNAVAILABLE",
  context_length_exceeded: "CONTEXT_LENGTH_EXCEEDED",
  payload_too_large: "PAYLOAD_TOO_LARGE",
  server_restarting: "SERVER_RESTARTING",
  client_closed_request: "CLIENT_CLOSED_REQUEST",
  internal_error: "INTERNAL_ERROR",
  no_healthy_deployment: "NO_HEALTHY_DEPLOYMENT",
  no_provider_key: "NO_HEALTHY_DEPLOYMENT",
  model_not_found: "NO_HEALTHY_DEPLOYMENT",
  account_not_assigned: "NO_HEALTHY_DEPLOYMENT",
};

const UPSTREAM_CODES = new Set(["upstream_error", "upstream_timeout", "upstream_url_blocked"]);
const UPSTREAM_TEXT = /^upstream /;
const CAPABILITY_STATUSES_EXCLUDED = new Set([401, 403, 408, 429]);
const SHAPE_CODES = new Set(["unsupported_parameter", "unsupported_endpoint", "invalid_request"]);

function saidByUpstream(err: GateError): boolean {
  return upstreamWords(err) !== null || UPSTREAM_CODES.has(err.code) || UPSTREAM_TEXT.test(err.message);
}

export function isUpstreamFailure(err: unknown): err is GateError {
  return err instanceof GateError && saidByUpstream(err);
}

export function chatFailureCode(err: unknown): ChatErrorCode {
  if (isRouterError(err)) return "NO_HEALTHY_DEPLOYMENT";
  const gate = err instanceof GateError ? err : toGateError(err);
  if (saidByUpstream(gate)) return contextOverflow(gate) ? "CONTEXT_LENGTH_EXCEEDED" : "UPSTREAM_ERROR";
  return HUB_CODES[gate.code] ?? "UPSTREAM_ERROR";
}

export function rejectsRequestShape(err: unknown): boolean {
  if (!(err instanceof GateError) || contextOverflow(err)) return false;
  if (!saidByUpstream(err) && !SHAPE_CODES.has(err.code)) return false;
  return err.status >= 400 && err.status < 500 && !CAPABILITY_STATUSES_EXCLUDED.has(err.status);
}

function passesThrough(err: unknown): boolean {
  if (err instanceof ApiProblem || err instanceof AuthError || err instanceof ZodError) return true;
  if (err instanceof GateError || isRouterError(err)) return false;
  return err instanceof Error && isActionCode(err.message);
}

function failureStatus(err: unknown): number {
  return err instanceof GateError ? err.status : 0;
}

const KEY_LIKE = /\b(?:Bearer\s+\S+|(?:sk|pk|rk|key|tok|token|ghp|gho|xox[abps])[-_][A-Za-z0-9_*.-]{6,})/gi;

export function withoutKeys(text: string): string {
  return text.replace(KEY_LIKE, "[key]");
}

export function logChatFailure(event: string, code: ChatErrorCode, err: unknown, meta: LogMeta): void {
  const { err: reason, ...named } = errorFields(err);
  const fields = { ...meta, code, upstreamStatus: failureStatus(err), ...named, err: withoutKeys(String(reason ?? "")) };
  if (code === "INTERNAL_ERROR") logger.error(event, fields);
  else if (CHAT_ERRORS[code].status >= 500) logger.warn(event, fields);
  else logger.info(event, fields);
}

export function chatRefusal(err: unknown, meta: LogMeta): unknown {
  if (passesThrough(err)) return err;
  const code = chatFailureCode(err);
  logChatFailure("chat.send_refused", code, err, meta);
  const spec = CHAT_ERRORS[code];
  return new GateError(spec.status, code.toLowerCase() as GatewayErrorCode, spec.detail);
}
