import type { PublicPool } from "@/types/routing";

export type ChatReasoning = "off" | "low" | "medium" | "high";

export type ChatSettings = {
  system?: string;
  serverIds?: string[];
  knowledgeIds?: string[];
  imageGeneration?: boolean;
  reasoning?: ChatReasoning;
};

export type ChatSettingsResolved = Required<ChatSettings>;

export type ChatModel = {
  id: string;
  route: PublicPool;
  label: string;
  provider: string | null;
  vision: boolean | null;
  tools: boolean | null;
  reasoning: boolean | null;
  contextTokens: number | null;
};

export type ChatModelTarget = ChatModel & { alias: string };

export type ChatServerKind = "remote" | "hosted" | "media" | "knowledge";

export type ChatServer = {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  instance: string | null;
  tools: number;
  defaultEnabled: boolean;
  needsSignIn: boolean;
  kind: ChatServerKind;
  instances: string[];
};

export type ChatKnowledge = { id: string; name: string; documents: number };

export type ChatLimits = {
  maxAttachments: number;
  maxAttachmentBytes: number;
  acceptedTypes: string[];
  maxMessageChars: number;
};

export type ChatSetup = {
  defaultModel: string | null;
  models: ChatModel[];
  servers: ChatServer[];
  knowledge: ChatKnowledge[];
  imageGeneration: { available: boolean; model: string | null };
  limits: ChatLimits;
};

export type ChatAttachmentKind = "image" | "document";

export type ChatAttachment = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: ChatAttachmentKind;
  width: number | null;
  height: number | null;
};

export type ChatUsage = {
  prompt: number;
  completion: number;
  total: number;
  cached: number | null;
  reasoning: number | null;
  costUsd: number | null;
  durationMs: number | null;
};

export type ChatToolStatus = "running" | "ok" | "error" | "denied";

export type ChatTextPart = { type: "text"; text: string };

export type ChatReasoningPart = { type: "reasoning"; text: string; durationMs: number | null };

export type ChatToolPart = {
  type: "tool";
  callId: string;
  server: string;
  serverName: string;
  tool: string;
  title: string;
  arguments: string;
  status: ChatToolStatus;
  output: string | null;
  durationMs: number | null;
};

export type ChatImagePart = { type: "image"; attachment: ChatAttachment; prompt: string | null };

export type ChatFilePart = { type: "file"; attachment: ChatAttachment };

export type ChatCitationPart = {
  type: "citation";
  index: number;
  title: string;
  source: string;
  url: string | null;
  snippet: string | null;
};

export type ChatMessagePart = ChatTextPart | ChatReasoningPart | ChatToolPart | ChatImagePart | ChatFilePart | ChatCitationPart;

export type ChatRole = "user" | "assistant";

export type ChatFinish = "stop" | "length" | "tool_limit" | "stopped" | "error";

export type ChatMessageError = { code: string; detail: string };

export type ChatMessage = {
  id: string;
  role: ChatRole;
  createdAt: string;
  model: string | null;
  parts: ChatMessagePart[];
  usage: ChatUsage | null;
  finish: ChatFinish | null;
  error: ChatMessageError | null;
};

export type ChatConversationSummary = {
  id: string;
  title: string;
  model: string;
  pinned: boolean;
  preview: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ChatConversation = ChatConversationSummary & {
  settings: ChatSettingsResolved;
  running: boolean;
  messages?: ChatMessage[];
};

export type ChatConversationPage = { rows: ChatConversationSummary[]; nextCursor: string | null };

export type ChatSendBody = {
  text: string;
  attachmentIds?: string[];
  model?: string;
  settings?: ChatSettings;
  retryOf?: string;
  editOf?: string;
};

export type ChatCreateBody = { model: string; settings?: ChatSettings; title?: string };

export type ChatPatchBody = { title?: string; pinned?: boolean; model?: string; settings?: ChatSettings };

export type ChatStreamEvents = {
  "message.start": { user: ChatMessage; assistant: { id: string; model: string; createdAt: string }; toolsOmitted?: true };
  "text.delta": { text: string };
  "reasoning.delta": { text: string };
  "tool.start": Pick<ChatToolPart, "callId" | "server" | "serverName" | "tool" | "title" | "arguments">;
  "tool.end": Pick<ChatToolPart, "callId" | "status" | "output" | "durationMs">;
  image: { attachment: ChatAttachment; prompt: string | null };
  citation: Omit<ChatCitationPart, "type">;
  usage: ChatUsage;
  title: { title: string };
  "message.end": { message: ChatMessage };
  error: ChatMessageError;
};

export type ChatStreamEventName = keyof ChatStreamEvents;

export type ChatStreamEvent = {
  [Name in ChatStreamEventName]: { event: Name; data: ChatStreamEvents[Name] };
}[ChatStreamEventName];
