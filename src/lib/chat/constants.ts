export const CHAT_ENDPOINT = "/internal-api/chat/messages";
export const CHAT_AGENT = "llmhub-chat";
export const CHAT_TITLE_AGENT = "llmhub-chat-title";
export const CHAT_OBJECT_KIND = "chat";

export const CHAT_PAGE_SIZE = 30;
export const CHAT_MAX_TITLE = 120;
export const CHAT_MAX_QUERY = 200;
export const CHAT_MAX_PREVIEW = 160;
export const CHAT_MAX_MESSAGE_CHARS = 60_000;
export const CHAT_MAX_SYSTEM_CHARS = 20_000;
export const CHAT_MAX_SELECTED = 100;
export const CHAT_MAX_ID = 128;
export const CHAT_MAX_MODEL_ID = 200;

export const CHAT_MAX_ATTACHMENTS = 10;
export const CHAT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const CHAT_THUMB_PX = 512;
export const CHAT_UNBOUND_TTL_MS = 24 * 60 * 60 * 1000;
export const CHAT_ORPHAN_GRACE_MS = 60 * 60 * 1000;
export const CHAT_ATTACHMENT_CACHE = "private, max-age=86400";
export const CHAT_ATTACHMENT_REVALIDATE = "private, no-cache";

export const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export const CHAT_DOCUMENT_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/html",
  "application/json",
] as const;

export const CHAT_ACCEPTED_TYPES: readonly string[] = [...CHAT_IMAGE_TYPES, ...CHAT_DOCUMENT_TYPES];

export const CHAT_DISPLAY_BYTES = 8 * 1024;
export const CHAT_HEARTBEAT_MS = 15_000;
export const CHAT_RUN_LEASE_MS = 45_000;
export const CHAT_RUN_RENEW_MS = 10_000;
export const CHAT_STOP_GRACE_MS = 20_000;
export const CHAT_STOPPING_PREFIX = "stop:";

export const CHAT_REASONING_LEVELS = ["off", "low", "medium", "high"] as const;
export const CHAT_FINISH_REASONS = ["stop", "length", "tool_limit", "stopped", "error"] as const;
export const CHAT_TITLE_SOURCES = ["none", "auto", "user"] as const;

export const CHAT_MAX_IMAGE_PIXELS = 50_000_000;
export const CHAT_MAX_UNBOUND_UPLOADS = 50;
export const CHAT_MAX_DOCUMENT_TEXT = 400_000;
export const CHAT_MAX_ATTACHMENT_NAME = 180;
export const CHAT_PURGE_BATCH = 200;

export const CHAT_UPLOAD_BODY_BYTES = CHAT_MAX_ATTACHMENT_BYTES + 64 * 1024;
export const CHAT_SEND_BODY_BYTES = (CHAT_MAX_MESSAGE_CHARS + CHAT_MAX_SYSTEM_CHARS) * 6 + 64 * 1024;

export const CHAT_MAX_OFFICE_UNPACKED_BYTES = 48 * 1024 * 1024;
export const CHAT_INLINE_BUDGET_BYTES = 32 * 1024 * 1024;
export const CHAT_MAX_USER_RUNS = 4;
export const CHAT_IMAGE_PNG_MAX_BYTES = 4 * 1024 * 1024;
