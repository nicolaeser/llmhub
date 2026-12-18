import { errorSummary } from "@/lib/logging/format";
import type {
  AnthropicErrorBody,
  AnthropicErrorDetails,
  AnthropicErrorType,
  GateErrorOptions,
  GatewayErrorCode,
  GatewayErrorType,
  OpenAIErrorBody,
} from "@/types/errors";

export const GATEWAY_ERRORS = {
  invalid_json: 400,
  invalid_request: 400,
  missing_required_parameter: 400,
  unsupported_parameter: 400,
  unsupported_endpoint: 400,
  pii_blocked: 400,
  guardrail_blocked: 400,
  cost_limit_exceeded: 400,
  context_length_exceeded: 400,
  file_not_found: 400,
  previous_response_not_found: 400,
  invalid_api_key: 401,
  permission_denied: 403,
  key_paused: 403,
  ip_not_allowed: 403,
  endpoint_not_allowed: 403,
  outside_access_window: 403,
  model_access_denied: 403,
  account_not_assigned: 403,
  content_logged: 403,
  pii_inspected: 403,
  model_not_found: 404,
  not_found: 404,
  batch_not_cancellable: 409,
  idempotency_key_reused: 409,
  idempotency_key_in_progress: 409,
  invite_already_used: 409,
  payload_too_large: 413,
  rate_limit_exceeded: 429,
  concurrency_limit_exceeded: 429,
  budget_exceeded: 429,
  client_closed_request: 499,
  internal_error: 500,
  upstream_error: 502,
  upstream_url_blocked: 502,
  no_healthy_deployment: 503,
  no_provider_key: 503,
  pii_detector_unavailable: 503,
  server_restarting: 503,
  upstream_timeout: 504,
} as const satisfies Record<string, number>;

export class GateError extends Error {
  readonly code: string;
  readonly param: string | null;
  readonly retryAt: number | null;
  readonly requestScoped: boolean;
  readonly details: AnthropicErrorDetails | null;
  readonly upstreamRequestId: string | null;
  readonly upstreamShouldRetry: boolean | null;

  constructor(
    readonly status: number,
    code: GatewayErrorCode,
    message: string,
    options: GateErrorOptions = {},
  ) {
    super(message);
    this.name = "GateError";
    this.code = options.upstreamCode || code;
    this.param = options.param ?? null;
    this.retryAt = options.retryAt ?? null;
    this.requestScoped = options.requestScoped ?? false;
    this.details = options.details ?? null;
    this.upstreamRequestId = options.upstreamRequestId ?? null;
    this.upstreamShouldRetry = options.upstreamShouldRetry ?? null;
  }

  get type(): GatewayErrorType {
    return gatewayErrorType(this.status, this.code);
  }
}

export const CLIENT_CLOSED_STATUS = GATEWAY_ERRORS.client_closed_request;
export const OVERLOADED_STATUS = 529;

export function clientClosedError(): GateError {
  return new GateError(CLIENT_CLOSED_STATUS, "client_closed_request", "the client closed the request before the upstream answered");
}

export function isClientClosed(err: unknown): boolean {
  return err instanceof GateError && err.code === "client_closed_request";
}

export function upstreamBlockedError(): GateError {
  return new GateError(502, "upstream_url_blocked", "the upstream address is link-local or cloud metadata and was refused", {
    requestScoped: true,
  });
}

export const AUTO_MODE_CHECK_RETIRED = "auto_mode_gateway_check_retired";

const REQUEST_SHAPE_STATUSES = new Set([400, 403, 422]);
const CAPABILITY_REJECTION =
  /capability_rejected:|auto_mode_gateway_check_retired|dangerous-tool-use-|\bsafeguards\b|unexpected value\(s\)|anthropic-beta/i;

export function capabilityRejected(err: unknown): boolean {
  if (!(err instanceof GateError) || !REQUEST_SHAPE_STATUSES.has(err.status)) return false;
  return err.details?.error_code === AUTO_MODE_CHECK_RETIRED || CAPABILITY_REJECTION.test(err.message);
}

export function isConnectionFailure(err: unknown): err is TypeError {
  return err instanceof TypeError && err.message === "fetch failed";
}

function causeText(cause: unknown): string {
  if (!(cause instanceof Error)) return "";
  const code = (cause as { code?: unknown }).code;
  const nested = cause instanceof AggregateError ? [...new Set(cause.errors.map(causeText).filter(Boolean))] : [];
  const message = cause.message || nested.join("; ");
  if (typeof code !== "string" || !code || message.includes(code)) return message;
  return message ? `${message} (${code})` : code;
}

export function connectionFailureReason(err: unknown): string {
  return isConnectionFailure(err) ? errorSummary(causeText(err.cause)) : "";
}

export function gatewayErrorType(status: number, code: string): GatewayErrorType {
  if (code === "budget_exceeded") return "insufficient_quota";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

export function anthropicErrorType(status: number): AnthropicErrorType {
  if (status === 401) return "authentication_error";
  if (status === 402) return "billing_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 504) return "timeout_error";
  if (status === OVERLOADED_STATUS) return "overloaded_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

export const CLIENT_RETRY_MAX_SECONDS = 60;

export function usageLimitReset(err: GateError, now = Date.now()): number | null {
  if (err.status !== 429 || err.requestScoped || err.retryAt === null) return null;
  return err.retryAt - now > CLIENT_RETRY_MAX_SECONDS * 1000 ? Math.ceil(err.retryAt / 1000) : null;
}

export function openAIErrorBody(err: GateError, now = Date.now()): OpenAIErrorBody {
  const error = { message: err.message, type: err.type, param: err.param, code: err.code };
  const resetsAt = usageLimitReset(err, now);
  if (resetsAt === null) return { error };
  return {
    error: {
      ...error,
      type: "usage_limit_reached",
      resets_at: resetsAt,
      resets_in_seconds: Math.max(1, resetsAt - Math.floor(now / 1000)),
    },
  };
}

export function anthropicErrorBody(
  status: number,
  message: string,
  requestId?: string,
  details?: AnthropicErrorDetails | null,
): AnthropicErrorBody {
  return {
    type: "error",
    error: { type: anthropicErrorType(status), message, ...(details ? { details } : {}) },
    ...(requestId ? { request_id: requestId } : {}),
  };
}
