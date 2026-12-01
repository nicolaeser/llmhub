import type { ConnectionAuthType, ConnectionProvider, ConnectionStatus, KnowledgeConnectionView, KnowledgeSourceView } from "@/types/knowledge";

export type JsonState = string | number | boolean | null | JsonState[] | { [key: string]: JsonState };

export type SyncTransport = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<Response>;

export type SyncBudget = {
  requests: number;
  bytes: number;
  deadline: number;
};

export type SyncHttpRequest = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  accept?: number[];
};

export type SyncHttpResponse = {
  status: number;
  headers: Headers;
  url: string;
  bytes: Uint8Array;
  text: () => string;
  json: () => unknown;
};

export type SyncHttp = {
  request: (url: string, init?: SyncHttpRequest) => Promise<SyncHttpResponse>;
  used: () => { requests: number; bytes: number };
};

export type SyncSecret = Record<string, string>;

export type ConnectionRuntime = {
  id: string;
  orgId: string | null;
  provider: ConnectionProvider;
  authType: ConnectionAuthType;
  config: Record<string, unknown>;
  secret: SyncSecret;
  internal: boolean;
};

export type ConnectorContext = {
  connection: ConnectionRuntime;
  http: SyncHttp;
  signal: AbortSignal;
  fileBytes: number;
  accessToken: () => Promise<string>;
};

export type SyncItem = {
  externalId: string;
  path: string;
  name: string;
  version: string;
  size: number | null;
  contentType: string;
  title: string;
  ref: Record<string, string>;
};

export type SyncPage = {
  items: SyncItem[];
  removed?: string[];
  next: JsonState;
  delta?: string;
};

export type SyncDocument = {
  payload: Uint8Array;
  filename: string;
  contentType: string;
  title: string;
};

export type BrowseEntry = {
  id: string;
  name: string;
  kind: "bucket" | "folder" | "repo" | "branch" | "space" | "page" | "database" | "drive" | "site" | "locale";
  hint: string;
  config: Record<string, string>;
  browsable: boolean;
};

export type ConnectionCheck = { account: string; detail: string };

export type SyncConnector = {
  provider: ConnectionProvider;
  delta: boolean;
  minIntervalMs: number;
  test: (ctx: ConnectorContext) => Promise<ConnectionCheck>;
  browse: (ctx: ConnectorContext, location: Record<string, string>) => Promise<BrowseEntry[]>;
  listPage: (ctx: ConnectorContext, source: Record<string, unknown>, state: JsonState, delta: string | null) => Promise<SyncPage>;
  fetch: (ctx: ConnectorContext, source: Record<string, unknown>, item: SyncItem) => Promise<SyncDocument>;
};

export type SyncCursor = {
  mode: "full" | "delta";
  list: JsonState;
  seen: string[];
  delta: string | null;
};

export type ProviderInfo = {
  provider: ConnectionProvider;
  authType: ConnectionAuthType;
  oauth: boolean;
  baseUrl: "none" | "optional" | "required";
};

export type KnowledgeConnectionList = {
  connections: KnowledgeConnectionView[];
  companies: { id: string; alias: string }[];
  redirectUri: string;
  oauthReady: boolean;
  canInternal: boolean;
  company: string | null;
};

export type ConnectionSaved = { connection: KnowledgeConnectionView };

export type ConnectionTested = { connection: KnowledgeConnectionView; check: ConnectionCheck | null };

export type OAuthStarted = { url: string };

export type ConnectionDisconnected = { connection: KnowledgeConnectionView; revocation: "revoked" | "failed" | "unsupported" | "none" };

export type BrowseResult = { entries: BrowseEntry[]; truncated: boolean };

export type SyncSourceSaved = { source: KnowledgeSourceView };

export type ConnectionStatusUpdate = { status: ConnectionStatus; lastError: string };

export type OAuthPending = {
  state: string;
  verifier: string;
  userId: string;
  sessionId: string;
  orgId: string | null;
  issuedAt: number;
  redirectUri: string;
};
