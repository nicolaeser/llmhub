type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type PlaygroundMessage = { role: "user" | "assistant"; content: string | ContentPart[]; sources?: PlaygroundSource[] };

export type PlaygroundSession = {
  id: string;
  title: string;
  model: string;
  system: string;
  messages: PlaygroundMessage[];
  updatedAt: number;
};

export type ReplayDraft = {
  system: string;
  history: PlaygroundMessage[];
  prompt: { text: string; images: string[] };
  tools: unknown[];
  dropped: boolean;
};

export type PlaygroundReplay = ReplayDraft & {
  id: string;
  model: string;
  truncated: boolean;
  masked: boolean;
};

export type PlaygroundKnowledgeBase = { id: string; name: string; orgName: string };

export type PlaygroundSource = { file_id: string; filename: string; score: number; text: string };
