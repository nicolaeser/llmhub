import type { Prisma } from "@/generated/prisma/client";
import type { AuthenticatedSession } from "@/types/auth";
import type { VectorFileError, VectorFileStatus, VectorStoreRow } from "@/types/rag";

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

export type ConnectionStatus = "unverified" | "connected" | "error" | "needs_auth";

export type KnowledgeFolderRow = Prisma.KnowledgeFolderGetPayload<object>;

export type KnowledgeSourceRow = Prisma.KnowledgeSourceGetPayload<object>;

export type KnowledgeConnectionRow = Prisma.KnowledgeConnectionGetPayload<object>;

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
  saveCursor: (cursor: Prisma.InputJsonValue) => Promise<void>;
};

export type SourceRunResult = { stats: Partial<SourceStats>; cursor?: Prisma.InputJsonValue; more?: boolean };

export type SourceRunner = (ctx: SourceRunContext) => Promise<SourceRunResult>;

export type SourceInput = {
  storeId: string;
  folderId: string | null;
  connectionId: string | null;
  kind: SourceKind;
  name: string;
  config: Prisma.InputJsonValue;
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
  config: Record<string, unknown>;
  hasSecret: boolean;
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
