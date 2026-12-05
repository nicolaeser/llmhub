export const SEARCH_KINDS = [
  "key",
  "console-user",
  "company",
  "department",
  "project",
  "person",
  "provider",
  "subscription-account",
  "model-group",
  "guardrails",
  "knowledge",
  "mcp-server",
] as const;

export type SearchKind = (typeof SEARCH_KINDS)[number];

export type SearchItem = {
  id: string;
  title: string;
  subtitle: string;
  target: { kind: SearchKind; id: string; params?: Record<string, string> };
};

export type SearchGroup = { kind: SearchKind; items: SearchItem[] };

export type SearchResult = { groups: SearchGroup[] };
