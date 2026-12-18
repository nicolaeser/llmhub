import { asRecord } from "@/lib/gateway/core";
import { restoreJson, vaultOf } from "@/lib/gateway/safety/pii-vault";
import { restoreChatSse } from "@/lib/gateway/safety/restore-chat";
import { keepSafeguardResults, restoreMessagesSse } from "@/lib/gateway/safety/restore-messages";
import { restoreResponsesSse } from "@/lib/gateway/safety/restore-responses";
import type { RequestTrace } from "@/types/gateway";

export function restoreClientJson<T>(trace: RequestTrace | undefined, value: T): T {
  const vault = vaultOf(trace);
  if (!vault?.size) return value;
  const restored = restoreJson(value, vault);
  const original = asRecord(value);
  const copy = asRecord(restored);
  return (original && copy ? keepSafeguardResults(original, copy) : restored) as T;
}

export function restoreClientChatStream(trace: RequestTrace | undefined, response: Response): Response {
  return restoreChatSse(response, vaultOf(trace));
}

export function restoreClientResponsesStream(trace: RequestTrace | undefined, response: Response): Response {
  return restoreResponsesSse(response, vaultOf(trace));
}

export function restoreClientMessagesStream(trace: RequestTrace | undefined, response: Response): Response {
  return restoreMessagesSse(response, vaultOf(trace));
}
