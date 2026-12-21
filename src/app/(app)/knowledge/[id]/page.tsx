"use client";

import { use, useCallback, useEffect, useState, useTransition } from "react";
import { Button, Card, toast, useOverlayState } from "@heroui/react";
import { FileUp, FolderPlus, Globe, Library, Pencil, PlugZap, RefreshCw, Type, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import PageHeader from "@/components/console/page-header";
import PageStatus from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useSearchParam } from "@/lib/hooks/use-search-param";
import { isActionFail } from "@/lib/http/action-result";
import type { KnowledgeDocumentView, KnowledgeFolderView, KnowledgeSourceView } from "@/types/knowledge";
import type { VectorStoreView } from "@/types/rag";
import { deleteKnowledgeFolderAction, loadKnowledgeStoreAction, removeKnowledgeDocumentsAction } from "../_action";
import AgentAccessCard from "../_components/agent-access-card";
import ConnectionsDialog from "../_components/connections-dialog";
import CrawlDialog from "../_components/crawl-dialog";
import DocumentsBrowser from "../_components/documents-browser";
import FilesDialog from "../_components/files-dialog";
import FolderDialog, { type FolderOutcome, type FolderTask } from "../_components/folder-dialog";
import SourcesPanel from "../_components/sources-panel";
import StorageMeter from "../_components/storage-meter";
import { detailBusy, storeBusy } from "../_components/store-activity";
import { StoreId, StoreModel, StoreOwner, StoreStatusChip } from "../_components/store-cells";
import StoreDialog from "../_components/store-dialog";
import SyncDialog from "../_components/sync-dialog";
import TextDialog from "../_components/text-dialog";
import VectorBanner from "../_components/vector-banner";

const POLL_MS = 4000;

type Tile = { id: "url" | "files" | "text" | "folder" | "sync"; icon: LucideIcon };

const TILES: Tile[] = [
  { id: "url", icon: Globe },
  { id: "files", icon: FileUp },
  { id: "text", icon: Type },
  { id: "folder", icon: FolderPlus },
  { id: "sync", icon: RefreshCw },
];

type SourceDialog = { kind: "crawl" | "sync"; source: KnowledgeSourceView | null; key: number };

export default function KnowledgeStoreRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations("Knowledge");
  const tCommon = useTranslations("Common");
  const showError = useErrorToast();
  const page = useActionData(() => loadKnowledgeStoreAction(id));
  const { data, setData } = page;
  const [folderId, setFolderId] = useState<string | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const [textFile, setTextFile] = useState<string | null>(null);
  const [folderTask, setFolderTask] = useState<FolderTask>({ kind: "create", parentId: null });
  const [sourceDialog, setSourceDialog] = useState<SourceDialog | null>(null);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const connectionReturn = useSearchParam("connection");
  const [seenReturn, setSeenReturn] = useState<string | null | undefined>(undefined);
  if (seenReturn !== connectionReturn) {
    setSeenReturn(connectionReturn);
    if (connectionReturn === "connected" || connectionReturn === "failed") setConnectionsOpen(true);
  }
  const [pendingDelete, setPendingDelete] = useState<string[]>([]);
  const [deletingFolder, setDeletingFolder] = useState<KnowledgeFolderView | null>(null);
  const [removing, startRemove] = useTransition();
  const uploadState = useOverlayState();
  const textState = useOverlayState();
  const folderState = useOverlayState();
  const editState = useOverlayState();
  const deleteDocsState = useOverlayState();
  const deleteFolderState = useOverlayState();
  const busy = data ? storeBusy(data.store) || detailBusy(data.detail.documents, data.detail.sources) : false;

  useEffect(() => {
    if (!busy) return;
    let active = true;
    const timer = setInterval(() => {
      loadKnowledgeStoreAction(id, false).then((result) => {
        if (!active || isActionFail(result)) return;
        setData((current) => ({ ...current, store: result.store, detail: result.detail }));
      });
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [busy, id, setData]);

  const setStore = useCallback((store: VectorStoreView) => setData((current) => ({ ...current, store })), [setData]);

  const patchDetail = useCallback(
    (update: (detail: NonNullable<typeof data>["detail"]) => NonNullable<typeof data>["detail"]) =>
      setData((current) => ({ ...current, detail: update(current.detail) })),
    [setData],
  );

  if (!data) {
    return <PageStatus icon={Library} title={t("title")} subtitle={t("subtitle")} state={page} />;
  }

  const { store, detail, canManage } = data;
  const folders = detail.folders;

  function bump() {
    setDialogKey((n) => n + 1);
  }

  function openTile(tile: Tile["id"]) {
    bump();
    if (tile === "url") setSourceDialog({ kind: "crawl", source: null, key: dialogKey + 1 });
    if (tile === "sync") setSourceDialog({ kind: "sync", source: null, key: dialogKey + 1 });
    if (tile === "files") uploadState.open();
    if (tile === "text") {
      setTextFile(null);
      textState.open();
    }
    if (tile === "folder") {
      setFolderTask({ kind: "create", parentId: folderId });
      folderState.open();
    }
  }

  function openFolderTask(task: FolderTask) {
    bump();
    setFolderTask(task);
    folderState.open();
  }

  function upsertDocument(document: KnowledgeDocumentView, replaced: string | null = null) {
    patchDetail((current) => {
      const rest = current.documents.filter((row) => row.fileId !== document.fileId && row.fileId !== replaced);
      const creators =
        current.creators.some((row) => row.id === document.createdBy) || !document.createdBy
          ? current.creators
          : [...current.creators, { id: document.createdBy, name: document.createdByName }];
      return { ...current, documents: [document, ...rest], creators };
    });
  }

  function upsertSource(source: KnowledgeSourceView) {
    patchDetail((current) => ({
      ...current,
      sources: current.sources.some((row) => row.id === source.id)
        ? current.sources.map((row) => (row.id === source.id ? source : row))
        : [source, ...current.sources],
    }));
    setData((current) => ({
      ...current,
      store: {
        ...current.store,
        activeSources:
          source.status === "queued" || source.status === "running" ? Math.max(1, current.store.activeSources) : current.store.activeSources,
      },
    }));
  }

  function folderDone(outcome: FolderOutcome) {
    if (outcome.kind === "created") patchDetail((current) => ({ ...current, folders: [...current.folders, outcome.folder] }));
    if (outcome.kind === "folders") patchDetail((current) => ({ ...current, folders: outcome.folders }));
    if (outcome.kind === "moved") {
      const moved = new Set(outcome.fileIds);
      patchDetail((current) => ({
        ...current,
        documents: current.documents.map((row) => (moved.has(row.fileId) ? { ...row, folderId: outcome.folderId } : row)),
      }));
    }
  }

  function askDeleteDocuments(fileIds: string[]) {
    setPendingDelete(fileIds);
    deleteDocsState.open();
  }

  function deleteDocuments() {
    const fileIds = pendingDelete;
    startRemove(async () => {
      const result = await removeKnowledgeDocumentsAction({ storeId: store.id, fileIds });
      if (isActionFail(result)) return showError(result.error);
      const gone = new Set(result.fileIds);
      setData((current) => ({
        ...current,
        store: result.store,
        detail: { ...current.detail, documents: current.detail.documents.filter((row) => !gone.has(row.fileId)) },
      }));
      deleteDocsState.close();
      toast(t("documents.removed", { count: result.removed }), { variant: "success" });
    });
  }

  function askDeleteFolder(folder: KnowledgeFolderView) {
    setDeletingFolder(folder);
    deleteFolderState.open();
  }

  function deleteFolder() {
    const folder = deletingFolder;
    if (!folder) return;
    startRemove(async () => {
      const result = await deleteKnowledgeFolderAction({ storeId: store.id, id: folder.id });
      if (isActionFail(result)) return showError(result.error);
      const gone = new Set(result.folderIds);
      setData((current) => ({
        ...current,
        store: result.store,
        detail: {
          ...current.detail,
          folders: current.detail.folders.filter((row) => !gone.has(row.id)),
          documents: current.detail.documents.filter((row) => !row.folderId || !gone.has(row.folderId)),
          sources: current.detail.sources.map((row) => (row.folderId && gone.has(row.folderId) ? { ...row, folderId: null } : row)),
        },
      }));
      if (folderId && gone.has(folderId)) setFolderId(folder.parentId);
      deleteFolderState.close();
      toast(t("folders.deleted"), { variant: "success" });
    });
  }

  const headerActions = (
    <div className="flex flex-wrap items-center gap-3">
      <StorageMeter className="w-56" label={t("storage.store")} meter={{ usedBytes: store.storageBytes, limitBytes: store.storageLimitBytes }} />
      {canManage ? (
        <>
          <Button variant="secondary" onPress={() => setConnectionsOpen(true)}>
            <PlugZap size={16} aria-hidden />
            {t("connections")}
          </Button>
          <Button
            variant="secondary"
            onPress={() => {
              bump();
              editState.open();
            }}
          >
            <Pencil size={16} aria-hidden />
            {t("editStore")}
          </Button>
        </>
      ) : null}
    </div>
  );

  return (
    <div className="space-y-5">
      <PageHeader
        icon={Library}
        title={store.name}
        subtitle={store.description || <StoreOwner store={store} />}
        back={{ href: "/knowledge", label: t("title") }}
        actions={headerActions}
      />

      <VectorBanner health={data.vectorHealth} canManage={canManage} />

      <Card>
        <Card.Content className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-muted">{t("columns.id")}</p>
            <StoreId store={store} />
          </div>
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-muted">{t("columns.model")}</p>
            <StoreModel store={store} />
          </div>
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-muted">{t("columns.status")}</p>
            <StoreStatusChip store={store} />
          </div>
          <div className="min-w-0 space-y-1">
            <p className="text-xs text-muted">{t("columns.files")}</p>
            <p className="text-sm tabular-nums text-foreground">
              {t("fileCounts", { completed: store.fileCounts.completed, total: store.fileCounts.total })}
            </p>
          </div>
        </Card.Content>
      </Card>

      {canManage ? (
        <section aria-label={t("tiles.label")} className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {TILES.map((tile) => (
            <Button key={tile.id} fullWidth size="lg" variant="secondary" onPress={() => openTile(tile.id)}>
              <tile.icon size={16} aria-hidden />
              {t("tiles.item", { tile: tile.id })}
            </Button>
          ))}
        </section>
      ) : null}

      <AgentAccessCard storeId={store.id} storeName={store.name} />

      <SourcesPanel
        store={store}
        sources={detail.sources}
        canManage={canManage}
        onSource={upsertSource}
        onRemoved={(result) => {
          setData((current) => ({
            ...current,
            store: result.store,
            detail: {
              ...current.detail,
              sources: current.detail.sources.filter((row) => row.id !== result.id),
              documents: result.removedDocuments
                ? current.detail.documents.filter((row) => row.sourceId !== result.id)
                : current.detail.documents.map((row) => (row.sourceId === result.id ? { ...row, sourceId: null } : row)),
            },
          }));
        }}
        onEdit={(source) => {
          bump();
          setSourceDialog({ kind: source.kind, source, key: dialogKey + 1 });
        }}
      />

      <DocumentsBrowser
        store={store}
        detail={detail}
        folderId={folderId}
        canManage={canManage}
        removing={removing}
        onFolder={setFolderId}
        onRenameFolder={(folder) => openFolderTask({ kind: "rename", folder })}
        onMoveFolder={(folder) => openFolderTask({ kind: "moveFolder", folder })}
        onDeleteFolder={askDeleteFolder}
        onMoveDocuments={(fileIds) => openFolderTask({ kind: "moveDocuments", fileIds, folderId })}
        onDeleteDocuments={askDeleteDocuments}
        onEditText={(document) => {
          bump();
          setTextFile(document.fileId);
          textState.open();
        }}
      />

      {canManage ? (
        <>
          <FilesDialog
            key={`files-${dialogKey}`}
            state={uploadState}
            store={store}
            folders={folders}
            folderId={folderId}
            maxUploadBytes={data.maxUploadBytes}
            onUploaded={(result) => {
              setStore(result.store);
              upsertDocument(result.document);
            }}
          />
          <TextDialog
            key={`text-${dialogKey}`}
            state={textState}
            store={store}
            folders={folders}
            folderId={folderId}
            fileId={textFile}
            onSaved={(result) => {
              setStore(result.store);
              upsertDocument(result.document, result.replaced);
            }}
          />
          <FolderDialog
            key={`folder-${dialogKey}`}
            state={folderState}
            storeId={store.id}
            storeName={store.name}
            folders={folders}
            task={folderTask}
            onDone={folderDone}
          />
          <StoreDialog
            key={`edit-${dialogKey}`}
            state={editState}
            editing={store}
            companies={[]}
            projects={[]}
            defaults={data.defaults}
            models={data.models}
            canTestModels={data.canTestModels}
            initialCompany=""
            defaultStoreLimitMb={data.storeLimitMb}
            onSaved={setStore}
          />
          <CrawlDialog
            key={`crawl-${sourceDialog?.kind === "crawl" ? sourceDialog.key : 0}`}
            storeId={store.id}
            folders={folders}
            folderId={sourceDialog?.source?.folderId ?? folderId}
            isOpen={sourceDialog?.kind === "crawl"}
            onOpenChange={(open) => {
              if (!open) setSourceDialog(null);
            }}
            onSourceSaved={upsertSource}
            source={sourceDialog?.kind === "crawl" ? sourceDialog.source : null}
          />
          <SyncDialog
            key={`sync-${sourceDialog?.kind === "sync" ? sourceDialog.key : 0}`}
            storeId={store.id}
            folders={folders}
            folderId={sourceDialog?.source?.folderId ?? folderId}
            isOpen={sourceDialog?.kind === "sync"}
            onOpenChange={(open) => {
              if (!open) setSourceDialog(null);
            }}
            onSourceSaved={upsertSource}
            source={sourceDialog?.kind === "sync" ? sourceDialog.source : null}
          />
          <ConnectionsDialog store={store} isOpen={connectionsOpen} onOpenChange={setConnectionsOpen} />
          <ConfirmDialog
            state={deleteDocsState}
            title={t("documents.deleteConfirm", { count: pendingDelete.length })}
            description={t("documents.deleteHint")}
            confirmLabel={tCommon("delete")}
            cancelLabel={tCommon("cancel")}
            pending={removing}
            onConfirm={deleteDocuments}
          />
          <ConfirmDialog
            state={deleteFolderState}
            title={t("folders.deleteConfirm", { name: deletingFolder?.name ?? "" })}
            description={t("folders.deleteHint")}
            confirmLabel={tCommon("delete")}
            cancelLabel={tCommon("cancel")}
            pending={removing}
            onConfirm={deleteFolder}
          />
        </>
      ) : null}
    </div>
  );
}
