import "server-only";
import { admit, allowModel, applyGuardrails, modelChain, withTrace } from "@/lib/gateway/access/gate";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { asRecord, stringifyContent } from "@/lib/gateway/core";
import { dispatchChat } from "@/lib/gateway/dispatch/chat";
import { restoreClientJson } from "@/lib/gateway/safety/restore-client";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { CHAT_ENDPOINT, CHAT_MAX_TITLE, CHAT_TITLE_AGENT } from "@/lib/chat/constants";
import { cutText } from "@/lib/chat/text";
import type { AuthenticatedSession } from "@/types/auth";
import type { Principal } from "@/types/gateway";

export const CHAT_TITLE_TIMEOUT_MS = 8_000;
export const CHAT_TITLE_FALLBACK_CHARS = 60;
const TITLE_INPUT_CHARS = 2_000;
const TITLE_WORDS = 8;

const TITLE_PROMPT = [
  "You name conversations.",
  `Reply with a short title of at most ${TITLE_WORDS} words for the conversation below, in the language of the user's message.`,
  "Reply with the title only: no quotes, no trailing period, no Markdown.",
].join(" ");

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function fallbackTitle(userText: string): string {
  const line = oneLine(userText);
  const cut = cutText(line, CHAT_TITLE_FALLBACK_CHARS);
  return cut.length < line.length ? `${cut.trimEnd()}…` : cut;
}

export function cleanTitle(raw: string): string {
  const first = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return "";
  const stripped = first
    .replace(/^#+\s*/, "")
    .replace(/^(?:title|titel)\s*:\s*/i, "")
    .replace(/^[*_"'“”„«»`]+|[*_"'“”„«»`]+$/g, "")
    .replace(/[.。]+$/, "")
    .trim();
  return cutText(oneLine(stripped), CHAT_MAX_TITLE).trim();
}

function titlePrincipal(session: AuthenticatedSession, conversationId: string): Principal {
  return { ...withTrace(consolePrincipal(session), CHAT_ENDPOINT), client: { session: conversationId, agent: CHAT_TITLE_AGENT } };
}

async function modelTitle(input: { session: AuthenticatedSession; conversationId: string; model: string; userText: string; answerText: string }): Promise<string> {
  const principal = titlePrincipal(input.session, input.conversationId);
  allowModel(principal, input.model);
  await admit(principal);
  const body = {
    model: input.model,
    messages: [
      { role: "system", content: TITLE_PROMPT },
      {
        role: "user",
        content: `User: ${cutText(input.userText, TITLE_INPUT_CHARS)}\n\nAssistant: ${cutText(input.answerText, TITLE_INPUT_CHARS)}`,
      },
    ],
    stream: false,
  };
  const { body: clean, output } = await applyGuardrails(body, principal);
  const aliases = modelChain(principal, input.model, clean);
  const { json } = await dispatchChat({ principal, model: input.model, body: clean, aliases, outputGuard: output });
  const restored = restoreClientJson(principal.trace, json);
  const choice = asRecord(Array.isArray(restored.choices) ? restored.choices[0] : null);
  return cleanTitle(stringifyContent(asRecord(choice?.message)?.content));
}

export async function chatTitle(input: {
  session: AuthenticatedSession;
  conversationId: string;
  model: string;
  userText: string;
  answerText: string;
  timeoutMs?: number;
}): Promise<string> {
  const fallback = fallbackTitle(input.userText);
  if (!oneLine(input.answerText) || !oneLine(input.userText)) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(resolve, input.timeoutMs ?? CHAT_TITLE_TIMEOUT_MS, "");
  });
  const generated = modelTitle(input).catch((err: unknown) => {
    logger.warn("chat.title_failed", errorFields(err));
    return "";
  });
  try {
    return (await Promise.race([generated, timeout])) || fallback;
  } finally {
    clearTimeout(timer);
  }
}
