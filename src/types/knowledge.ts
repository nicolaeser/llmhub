import type { JsonValue, Row } from "@/lib/db/types";
import type { AuthenticatedSession } from "@/types/auth";
import type { VectorFileError, VectorFileStatus, VectorStoreRow, VectorStoreView } from "@/types/rag";

export type KnowledgeLevel = "read" | "manage";

export type DocumentOrigin = "file" | "text" | "url" | "sync";

export type SourceKind = "crawl" | "sync";

export type SourceSchedule = "manual" | "daily" | "weekly" | "monthly";

export type SourceStatus = "idle" | "queued" | "running" | "failed";

export type ConnectionProvider =
  | "s3"
  | "webdav"
  | "git"
  | "google_drive"
  | "onedrive"
  | "confluence"
  | "notion"
  | "wikijs";

export type ConnectionAuthType = "static" | "oauth";

export type ConnectionAuthMode = "static" | "oauth" | "app_secret" | "app_certificate" | "service_account";

export type ConnectionSite = { id: string; name: string; url: string };

export type ConnectionGrantView = {
  scopes: string[];
  requested: string[];
  by: string;
  byName: string;
  at: string | null;
  refreshable: boolean;
  expiresAt: string | null;
};

export type ConnectionStatus = "unverified" | "connected" | "error" | "needs_auth";

export type KnowledgeFolderRow = Row<"KnowledgeFolder">;

export type KnowledgeSourceRow = Row<"KnowledgeSource">;

export type KnowledgeConnectionRow = Row<"KnowledgeConnection">;

export type SourceStats = {
  discovered: number;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  skipped: number;
  failed: number;
};

export type SourceDocumentInput = {
  externalId: string;
  filename: string;
  title: string;
  contentType: string;
  payload: Uint8Array;
  remoteVersion: string;
  folderId?: string | null;
};

export type SourceDocumentOutcome = "added" | "updated" | "unchanged";

export type ManualDocumentInput = {
  store: VectorStoreRow;
  origin: Extract<DocumentOrigin, "file" | "text">;
  filename: string;
  title: string;
  contentType: string;
  payload: Uint8Array;
  folderId: string | null;
  createdBy: string;
  replaceFileId?: string;
};

export type SourceRunContext = {
  source: KnowledgeSourceRow;
  store: VectorStoreRow;
  signal: AbortSignal;
  heartbeat: () => Promise<boolean>;
  upsert: (document: SourceDocumentInput) => Promise<SourceDocumentOutcome>;
  known: () => Promise<Map<string, { fileId: string; remoteVersion: string; contentHash: string }>>;
  remove: (externalIds: string[]) => Promise<number>;
  saveCursor: (cursor: JsonValue) => Promise<void>;
};

export type SourceRunResult = { stats: Partial<SourceStats>; cursor?: JsonValue; more?: boolean };

export type SourceRunner = (ctx: SourceRunContext) => Promise<SourceRunResult>;

export type SourceInput = {
  storeId: string;
  folderId: string | null;
  connectionId: string | null;
  kind: SourceKind;
  name: string;
  config: JsonValue;
  schedule: SourceSchedule;
  autoRemove: boolean;
  autoDiscover: boolean;
};

export type SourcePatch = Partial<Omit<SourceInput, "storeId" | "kind">>;

export type KnowledgeSourceView = {
  id: string;
  storeId: string;
  folderId: string | null;
  connectionId: string | null;
  connectionName: string;
  provider: ConnectionProvider | null;
  kind: SourceKind;
  name: string;
  config: Record<string, unknown>;
  schedule: SourceSchedule;
  autoRemove: boolean;
  autoDiscover: boolean;
  status: SourceStatus;
  stats: SourceStats;
  documents: number;
  lastError: string;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  nextRunAt: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
};

export type KnowledgeFolderView = {
  id: string;
  storeId: string;
  parentId: string | null;
  name: string;
  createdAt: string;
  documents?: number;
};

export type KnowledgeDocumentView = {
  fileId: string;
  storeId: string;
  folderId: string | null;
  sourceId: string | null;
  origin: DocumentOrigin;
  filename: string;
  title: string;
  externalId: string;
  contentType: string;
  status: VectorFileStatus;
  error: VectorFileError | null;
  bytes: number;
  usageBytes: number;
  chunkCount: number;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
};

export type KnowledgeConnectionView = {
  id: string;
  orgId: string | null;
  provider: ConnectionProvider;
  name: string;
  authType: ConnectionAuthType;
  authMode: ConnectionAuthMode;
  config: Record<string, unknown>;
  hasSecret: boolean;
  grant: ConnectionGrantView | null;
  sites: ConnectionSite[];
  status: ConnectionStatus;
  lastError: string;
  checkedAt: string | null;
  expiresAt: string | null;
  sources: number;
  createdAt: string;
};

export type StorageMeter = { usedBytes: number; limitBytes: number | null };

export type StorageUsageView = {
  global: StorageMeter;
  company: StorageMeter | null;
  user: StorageMeter | null;
};

export type KnowledgeAccessMode = "all" | "selected";

export type KnowledgeSettings = {
  access: KnowledgeAccessMode;
  storage_limit_mb: number | null;
  company_limit_mb: number | null;
  store_limit_mb: number | null;
};

export type KnowledgeAccessState = {
  enabled: boolean;
  canGovern: boolean;
};

export type KnowledgePolicyView = {
  orgId: string;
  orgName: string;
  enabled: boolean;
  configured: boolean;
  storageLimitMb: number | null;
  userLimitMb: number | null;
  restrictUsers: boolean;
  userIds: string[];
  usedBytes: number;
};

export type KnowledgeAccessUser = { id: string; name: string; orgId: string };

export type KnowledgeAccessView = {
  settings: KnowledgeSettings;
  policies: KnowledgePolicyView[];
  users: KnowledgeAccessUser[];
  usage: StorageUsageView;
};

export type KnowledgePolicyInput = {
  orgId: string;
  enabled: boolean;
  storageLimitMb: number | null;
  userLimitMb: number | null;
  restrictUsers: boolean;
  userIds: string[];
};

export type KnowledgeCreator = { id: string; name: string };

export type KnowledgeStoreDetail = {
  storeId: string;
  folders: KnowledgeFolderView[];
  documents: KnowledgeDocumentView[];
  sources: KnowledgeSourceView[];
  creators: KnowledgeCreator[];
  truncated: boolean;
};

export type KnowledgeActivity = {
  stores: VectorStoreView[];
  sources: KnowledgeSourceView[];
  usage: StorageUsageView;
};

export type TextDocumentView = {
  fileId: string;
  title: string;
  folderId: string | null;
  content: string;
};

export type VectorBackend = "pgvector" | "memory";

export type VectorHealthState = "ready" | "unconfigured" | "unreachable" | "extension_missing" | "backfilling";

export type VectorHealth = {
  state: VectorHealthState;
  backend: VectorBackend;
  detail: string;
  pendingChunks: number;
  checkedAt: string;
};

export type KnowledgeDialogProps = {
  storeId: string;
  folders: KnowledgeFolderView[];
  folderId: string | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSourceSaved: (source: KnowledgeSourceView) => void;
};

export type KnowledgeSourceEditProps = KnowledgeDialogProps & { source: KnowledgeSourceView | null };

export type KnowledgeSession = AuthenticatedSession;
