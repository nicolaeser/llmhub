import type { z } from "zod";
import type { messagesContentBlockSchema, messagesRequestBlockSchema, messagesRequestSchema, messagesToolSchema } from "@/schemas/anthropic";

export type MessagesRequest = z.infer<typeof messagesRequestSchema>;

export type MessagesContentBlock = z.infer<typeof messagesContentBlockSchema>;

export type MessagesRequestBlock = z.infer<typeof messagesRequestBlockSchema>;

export type MessagesTool = z.infer<typeof messagesToolSchema>;

export type ChatMediaLimit = "files" | "all";

export type ChatLimits = {
  media?: ChatMediaLimit;
  instructionsInTurns?: boolean;
  efforts?: Record<string, string | null>;
  outputCap?: number;
  outputRoom?: number;
  freeToolChoice?: boolean;
  plainSchemas?: boolean;
  withoutHints?: boolean;
};

export type DataUrl = { mediaType: string; data: string };

export type AnthropicUsage = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

export type MessagesStreamOptions = { inputTokens?: number };
