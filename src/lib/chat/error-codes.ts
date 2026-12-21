import type { ChatMessageError } from "@/types/chat";

export const CHAT_ERRORS = {
  GUARDRAIL_BLOCKED: { status: 400, detail: "The guardrail policy blocked this message or a tool result." },
  PII_BLOCKED: { status: 400, detail: "The PII policy blocked this message or a tool result." },
  CONTEXT_LENGTH_EXCEEDED: {
    status: 400,
    detail: "The conversation is too long for this model. Start a new conversation or choose a model with a larger context.",
  },
  MODEL_ACCESS_DENIED: { status: 403, detail: "You may not use this model." },
  PAYLOAD_TOO_LARGE: { status: 413, detail: "The message and its attachments are too large to send." },
  BUDGET_EXCEEDED: { status: 429, detail: "The spending limit that applies to you is reached." },
  RATE_LIMIT_EXCEEDED: { status: 429, detail: "You sent too many requests in a short time. Wait a moment and try again." },
  CONCURRENCY_LIMIT_EXCEEDED: { status: 429, detail: "Too many answers are running at the same time. Wait for one to finish." },
  CLIENT_CLOSED_REQUEST: { status: 499, detail: "The request ended before the answer started." },
  INTERNAL_ERROR: { status: 500, detail: "The answer failed because of an internal error." },
  UPSTREAM_ERROR: { status: 502, detail: "The model provider could not answer. Try again or choose another model." },
  NO_HEALTHY_DEPLOYMENT: { status: 503, detail: "The model is not available right now. Try again later or choose another model." },
  PII_DETECTOR_UNAVAILABLE: { status: 503, detail: "PII detection is unavailable, so the message was not sent." },
  SERVER_RESTARTING: { status: 503, detail: "The server is restarting. Try again in a few seconds." },
  CONTENT_FILTERED: { status: 200, detail: "A content filter blocked the answer." },
  INCOMPLETE: { status: 200, detail: "The model did not return a complete answer." },
  INTERRUPTED: { status: 200, detail: "The answer was interrupted." },
} as const satisfies Record<string, { status: number; detail: string }>;

export type ChatErrorCode = keyof typeof CHAT_ERRORS;

export const CHAT_FALLBACK_ERROR: ChatErrorCode = "UPSTREAM_ERROR";

export function isChatErrorCode(code: string): code is ChatErrorCode {
  return Object.hasOwn(CHAT_ERRORS, code);
}

export function chatErrorCode(raw: string): ChatErrorCode {
  const code = raw.trim().toUpperCase();
  return isChatErrorCode(code) ? code : CHAT_FALLBACK_ERROR;
}

export function chatError(raw: string): ChatMessageError {
  const code = chatErrorCode(raw);
  return { code, detail: CHAT_ERRORS[code].detail };
}
