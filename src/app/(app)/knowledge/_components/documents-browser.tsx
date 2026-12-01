"use client";

import { useMemo, useState } from "react";
import {
  Alert,
  Breadcrumbs,
  Button,
  Card,
  Checkbox,
  Chip,
  Dropdown,
  SearchField,
  Spinner,
  Table,
} from "@heroui/react";
import { FileText, Folder, FolderInput, MoreHorizontal, SearchX, Trash2 } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import EmptyState from "@/components/console/empty-state";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import SearchSelect from "@/components/console/search-select";
import { useClock } from "@/lib/hooks/use-clock";
import { formatBytes } from "@/lib/utils/bytes";
import type { KnowledgeDocumentView, KnowledgeFolderView, KnowledgeStoreDetail } from "@/types/knowledge";
import type { VectorFileStatus, VectorStoreView } from "@/types/rag";
import {
  ALL,
  childFolders,
  documentType,
  filtersActive,
  folderDocumentCount,
  folderPathLabel,
  folderTrail,
  matchesFilters,
  typeOptions,
} from "./documents-view";

type TableSelection = "all" | Set<string | number>;

const ROOT = ":root";

const FILE_COLOR = {
  in_progress: "warning",
  completed: "success",
  failed: "danger",
  cancelled: "default",
} as const satisfies Record<VectorFileStatus, "warning" | "success" | "danger" | "default">;

type Row = { kind: "folder"; folder: KnowledgeFolderView } | { kind: "document"; document: KnowledgeDocumentView };

export default function DocumentsBrowser({
  store,
  detail,
  folderId,
  canManage,
  removing,
  onFolder,
  onRenameFolder,
  onMoveFolder,
  onDeleteFolder,
  onMoveDocuments,
  onDeleteDocuments,
  onEditText,
}: {
  store: VectorStoreView;
  detail: KnowledgeStoreDetail;
  folderId: string | null;
  canManage: boolean;
  removing: boolean;
  onFolder: (folderId: string | null) => void;
  onRenameFolder: (folder: KnowledgeFolderView) => void;
  onMoveFolder: (folder: KnowledgeFolderView) => void;
  onDeleteFolder: (folder: KnowledgeFolderView) => void;
  onMoveDocuments: (fileIds: string[]) => void;
  onDeleteDocuments: (fileIds: string[]) => void;
  onEditText: (document: KnowledgeDocumentView) => void;
}) {
  const t = useTranslations("Knowledge.documents");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(30_000);
  const [query, setQuery] = useState("");
  const [type, setType] = useState(ALL);
  const [creator, setCreator] = useState(ALL);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const filters = { query, type, creator };
  const filtering = filtersActive(filters);
  const { folders, documents } = detail;
  const options = useMemo(() => typeOptions(documents), [documents]);

  const rows = useMemo<Row[]>(() => {
    if (filtering) {
      return documents.filter((document) => matchesFilters(document, { query, type, creator })).map((document) => ({ kind: "document", document }));
    }
    return [
      ...childFolders(folders, folderId).map((folder): Row => ({ kind: "folder", folder })),
      ...documents.filter((document) => document.folderId === folderId).map((document): Row => ({ kind: "document", document })),
    ];
  }, [filtering, documents, folders, folderId, query, type, creator]);

  const visibleIds = rows.flatMap((row) => (row.kind === "document" ? [row.document.fileId] : []));
  const chosen = visibleIds.filter((id) => selected.has(id));
  const trail = folderTrail(folders, folderId);

  function toggle(fileId: string, on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(fileId);
      else next.delete(fileId);
      return next;
    });
  }

  function onTableSelection(keys: TableSelection) {
    const picked = keys === "all"
      ? visibleIds
      : [...keys].flatMap((key) => {
          const value = String(key);
          return value.startsWith("document:") ? [value.slice("document:".length)] : [];
        });
    const visible = new Set(visibleIds);
    setSelected((current) => {
      const next = new Set(current);
      for (const id of visible) next.delete(id);
      for (const id of picked) if (visible.has(id)) next.add(id);
      return next;
    });
  }

  function statusChip(document: KnowledgeDocumentView) {
    return (
      <Chip size="sm" variant="soft" color={FILE_COLOR[document.status]}>
        {document.status === "in_progress" ? <Spinner size="sm" color="current" /> : null}
        {t("status", { status: document.status })}
      </Chip>
    );
  }

  function errorLine(document: KnowledgeDocumentView) {
    if (!document.error) return null;
    return (
      <div className="space-y-0.5">
        <p className="text-xs text-danger">{t("error", { code: document.error.code })}</p>
        <p className="text-xs break-words text-muted">{document.error.message}</p>
      </div>
    );
  }

  function typeLabel(document: KnowledgeDocumentView) {
    return (
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm text-foreground">{t("origin", { origin: document.origin })}</p>
        <p className="font-mono text-xs text-muted">{documentType(document)}</p>
      </div>
    );
  }

  function nameCell(row: Row) {
    if (row.kind === "folder") {
      const count = folderDocumentCount(folders, documents, row.folder.id);
      return (
        <Button variant="ghost" size="sm" onPress={() => onFolder(row.folder.id)} aria-label={t("openFolder", { name: row.folder.name })}>
          <Folder size={16} aria-hidden />
          <span className="min-w-0 text-left">
            <span className="block break-words font-medium text-foreground">{row.folder.name}</span>
            <span className="block text-xs text-muted">{t("folderCount", { count })}</span>
          </span>
        </Button>
      );
    }
    const document = row.document;
    return (
      <div className="flex min-w-0 items-start gap-2">
        <FileText size={16} aria-hidden className="mt-0.5 shrink-0 text-muted" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium break-all text-foreground">{document.title}</p>
          {document.title !== document.filename ? <p className="text-xs break-all text-muted">{document.filename}</p> : null}
          {filtering && document.folderId ? (
            <p className="text-xs break-words text-muted">{folderPathLabel(folders, document.folderId)}</p>
          ) : null}
          {errorLine(document)}
        </div>
      </div>
    );
  }

  function folderMenu(folder: KnowledgeFolderView) {
    return (
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" aria-label={t("folderActions", { name: folder.name })}>
          <MoreHorizontal size={14} aria-hidden />
        </Button>
        <Dropdown.Popover>
          <Dropdown.Menu
            aria-label={t("folderActions", { name: folder.name })}
            onAction={(action) => {
              if (action === "rename") onRenameFolder(folder);
              if (action === "move") onMoveFolder(folder);
              if (action === "delete") onDeleteFolder(folder);
            }}
          >
            <Dropdown.Item id="rename" textValue={t("rename")}>
              {t("rename")}
            </Dropdown.Item>
            <Dropdown.Item id="move" textValue={t("move")}>
              {t("move")}
            </Dropdown.Item>
            <Dropdown.Item id="delete" textValue={t("deleteFolder")} variant="danger">
              {t("deleteFolder")}
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    );
  }

  function documentMenu(document: KnowledgeDocumentView) {
    const editable = document.origin === "text";
    return (
      <Dropdown>
        <Button isIconOnly size="sm" variant="ghost" aria-label={t("documentActions", { name: document.title })}>
          <MoreHorizontal size={14} aria-hidden />
        </Button>
        <Dropdown.Popover>
          <Dropdown.Menu
            aria-label={t("documentActions", { name: document.title })}
            onAction={(action) => {
              if (action === "edit") onEditText(document);
              if (action === "move") onMoveDocuments([document.fileId]);
              if (action === "delete") onDeleteDocuments([document.fileId]);
            }}
          >
            {editable ? (
              <Dropdown.Item id="edit" textValue={t("edit")}>
                {t("edit")}
              </Dropdown.Item>
            ) : null}
            <Dropdown.Item id="move" textValue={t("move")}>
              {t("move")}
            </Dropdown.Item>
            <Dropdown.Item id="delete" textValue={t("delete")} variant="danger">
              {t("delete")}
            </Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown.Popover>
      </Dropdown>
    );
  }

  function rowActions(row: Row) {
    if (!canManage) return null;
    return row.kind === "folder" ? folderMenu(row.folder) : documentMenu(row.document);
  }

  function checkbox(label: string, table: boolean, fileId?: string) {
    return (
      <Checkbox
        aria-label={label}
        slot={table ? "selection" : undefined}
        isSelected={table || !fileId ? undefined : selected.has(fileId)}
        onChange={table || !fileId ? undefined : (on) => toggle(fileId, on)}
      >
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
        </Checkbox.Content>
      </Checkbox>
    );
  }

  function selectBox(row: Row, table: boolean) {
    if (!canManage || row.kind !== "document") return null;
    return checkbox(t("select", { name: row.document.title }), table, row.document.fileId);
  }

  function rowKey(row: Row): string {
    return row.kind === "folder" ? `folder:${row.folder.id}` : `document:${row.document.fileId}`;
  }

  const creatorName = (document: KnowledgeDocumentView) => document.createdByName || t("unknownCreator");

  return (
    <Card>
      <Card.Header className="gap-3">
        <Breadcrumbs onAction={(key) => onFolder(key === ROOT ? null : String(key))} aria-label={t("location")}>
          <Breadcrumbs.Item id={ROOT}>{store.name}</Breadcrumbs.Item>
          {trail.map((folder) => (
            <Breadcrumbs.Item key={folder.id} id={folder.id}>
              {folder.name}
            </Breadcrumbs.Item>
          ))}
        </Breadcrumbs>
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <SearchField value={query} onChange={setQuery} aria-label={t("search")} className="w-full sm:max-w-xs">
            <SearchField.Group>
              <SearchField.SearchIcon />
              <SearchField.Input placeholder={t("search")} />
              <SearchField.ClearButton aria-label={tCommon("close")} />
            </SearchField.Group>
          </SearchField>
          <SearchSelect
            hideLabel
            label={t("typeFilter")}
            items={[
              { id: ALL, label: t("allTypes") },
              ...options.origins.map((origin) => ({ id: `origin:${origin}`, label: t("origin", { origin }) })),
              ...options.extensions.map((extension) => ({ id: `ext:${extension}`, label: t("extension", { extension }) })),
            ]}
            value={type}
            onChange={setType}
            className="w-full sm:max-w-48"
          />
          <SearchSelect
            hideLabel
            label={t("creatorFilter")}
            items={[{ id: ALL, label: t("allCreators") }, ...detail.creators.map((item) => ({ id: item.id, label: item.name }))]}
            value={creator}
            onChange={setCreator}
            className="w-full sm:max-w-48"
          />
        </div>
      </Card.Header>
      <Card.Content className="space-y-3">
        {detail.truncated ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description>{t("truncated", { count: documents.length })}</Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
        {canManage && chosen.length ? (
          <div className="flex flex-wrap items-center gap-2" aria-live="polite">
            <p className="text-sm text-foreground">{t("selected", { count: chosen.length })}</p>
            <Button size="sm" variant="secondary" onPress={() => onMoveDocuments(chosen)}>
              <FolderInput size={14} aria-hidden />
              {t("move")}
            </Button>
            <Button size="sm" variant="danger-soft" isPending={removing} onPress={() => onDeleteDocuments(chosen)}>
              <Trash2 size={14} aria-hidden />
              {t("delete")}
            </Button>
            <Button size="sm" variant="ghost" onPress={() => setSelected(new Set())}>
              {t("clearSelection")}
            </Button>
          </div>
        ) : null}
        {rows.length === 0 ? (
          filtering ? (
            <EmptyState icon={SearchX} title={t("noMatches")} description={t("noMatchesHint")} />
          ) : (
            <EmptyState icon={FileText} title={t("emptyTitle")} description={t("empty")} />
          )
        ) : (
          <>
            <RowCards label={t("title")}>
              {rows.map((row) => (
                <RowCard
                  key={rowKey(row)}
                  variant="secondary"
                  title={nameCell(row)}
                  aside={
                    <div className="flex items-center gap-1">
                      {selectBox(row, false)}
                      {rowActions(row)}
                    </div>
                  }
                  chips={row.kind === "document" ? statusChip(row.document) : undefined}
                  details={
                    row.kind === "document"
                      ? [
                          { label: t("columns.type"), value: typeLabel(row.document) },
                          { label: t("columns.size"), value: formatBytes(format, row.document.bytes) },
                          { label: t("columns.createdBy"), value: creatorName(row.document) },
                          { label: t("columns.updated"), value: format.relativeTime(new Date(row.document.updatedAt), now) },
                        ]
                      : []
                  }
                />
              ))}
            </RowCards>
            <Table aria-label={t("title")} className={TABLE_FROM_LG}>
              <Table.ScrollContainer>
                <Table.Content
                  aria-label={t("title")}
                  className="min-w-[48rem]"
                  selectionMode={canManage ? "multiple" : "none"}
                  selectedKeys={new Set(visibleIds.filter((id) => selected.has(id)).map((id) => `document:${id}`))}
                  disabledKeys={rows.flatMap((row) => (row.kind === "folder" ? [`folder:${row.folder.id}`] : []))}
                  onSelectionChange={onTableSelection}
                >
                  <Table.Header>
                    <Table.Column id="select">
                      {canManage && visibleIds.length ? (
                        checkbox(t("selectAll"), true)
                      ) : (
                        <span className="sr-only">{t("selectAll")}</span>
                      )}
                    </Table.Column>
                    <Table.Column isRowHeader id="name">
                      {t("columns.name")}
                    </Table.Column>
                    <Table.Column id="type">{t("columns.type")}</Table.Column>
                    <Table.Column id="status">{t("columns.status")}</Table.Column>
                    <Table.Column id="size">{t("columns.size")}</Table.Column>
                    <Table.Column id="createdBy">{t("columns.createdBy")}</Table.Column>
                    <Table.Column id="updated">{t("columns.updated")}</Table.Column>
                    <Table.Column id="actions">
                      <span className="sr-only">{tCommon("actions")}</span>
                    </Table.Column>
                  </Table.Header>
                  <Table.Body>
                    {rows.map((row) => (
                      <Table.Row key={rowKey(row)} id={rowKey(row)}>
                        <Table.Cell>{selectBox(row, true)}</Table.Cell>
                        <Table.Cell>{nameCell(row)}</Table.Cell>
                        <Table.Cell>{row.kind === "document" ? typeLabel(row.document) : t("folder")}</Table.Cell>
                        <Table.Cell>{row.kind === "document" ? statusChip(row.document) : null}</Table.Cell>
                        <Table.Cell>
                          {row.kind === "document" ? (
                            <span className="text-sm tabular-nums">{formatBytes(format, row.document.bytes)}</span>
                          ) : null}
                        </Table.Cell>
                        <Table.Cell>
                          {row.kind === "document" ? <span className="text-sm break-words">{creatorName(row.document)}</span> : null}
                        </Table.Cell>
                        <Table.Cell>
                          <span className="text-sm">
                            {format.relativeTime(
                              new Date(row.kind === "document" ? row.document.updatedAt : row.folder.createdAt),
                              now,
                            )}
                          </span>
                        </Table.Cell>
                        <Table.Cell>{rowActions(row)}</Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table>
          </>
        )}
      </Card.Content>
    </Card>
  );
}
