import { CHAT_MAX_ID, CHAT_MAX_SELECTED, CHAT_MAX_SYSTEM_CHARS, CHAT_REASONING_LEVELS } from "@/lib/chat/constants";
import type { ChatReasoning, ChatSettings, ChatSettingsResolved } from "@/types/chat";

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= CHAT_MAX_ID);
  return [...new Set(ids)].slice(0, CHAT_MAX_SELECTED);
}

function reasoningOf(value: unknown): ChatReasoning {
  return CHAT_REASONING_LEVELS.find((level) => level === value) ?? "off";
}

export function storedSettings(raw: unknown): ChatSettingsResolved {
  const settings = recordOf(raw);
  return {
    system: typeof settings.system === "string" ? settings.system.slice(0, CHAT_MAX_SYSTEM_CHARS) : "",
    serverIds: idList(settings.serverIds),
    knowledgeIds: idList(settings.knowledgeIds),
    imageGeneration: settings.imageGeneration === true,
    reasoning: reasoningOf(settings.reasoning),
  };
}

export function mergeSettings(current: ChatSettingsResolved, patch?: ChatSettings): ChatSettingsResolved {
  if (!patch) return storedSettings(current);
  const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  return storedSettings({ ...current, ...defined });
}

export function selectsTools(settings: Pick<ChatSettingsResolved, "serverIds" | "knowledgeIds" | "imageGeneration">): boolean {
  return settings.serverIds.length > 0 || settings.knowledgeIds.length > 0 || settings.imageGeneration;
}

export function withoutTools(settings: ChatSettingsResolved): ChatSettingsResolved {
  return { ...settings, serverIds: [], knowledgeIds: [], imageGeneration: false };
}
