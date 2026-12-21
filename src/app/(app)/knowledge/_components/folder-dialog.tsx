"use client";

import { useState, useTransition } from "react";
import { FieldError, Input, Label, TextField, toast, type useOverlayState } from "@heroui/react";
import { FolderInput, FolderPen, FolderPlus } from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MAX_FOLDER_NAME } from "@/schemas/rag";
import type { KnowledgeFolderView } from "@/types/knowledge";
import { createKnowledgeFolderAction, moveKnowledgeDocumentsAction, moveKnowledgeFolderAction, renameKnowledgeFolderAction } from "../_action";
import FolderPicker from "./folder-picker";

export type FolderTask =
  | { kind: "create"; parentId: string | null }
  | { kind: "rename"; folder: KnowledgeFolderView }
  | { kind: "moveFolder"; folder: KnowledgeFolderView }
  | { kind: "moveDocuments"; fileIds: string[]; folderId: string | null };

export type FolderOutcome =
  | { kind: "created"; folder: KnowledgeFolderView }
  | { kind: "folders"; folders: KnowledgeFolderView[] }
  | { kind: "moved"; fileIds: string[]; folderId: string | null };

const ICONS = { create: FolderPlus, rename: FolderPen, moveFolder: FolderInput, moveDocuments: FolderInput } as const;

function nameValid(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && !/[\\/]/.test(trimmed);
}

export default function FolderDialog({
  state,
  storeId,
  storeName,
  folders,
  task,
  onDone,
}: {
  state: ReturnType<typeof useOverlayState>;
  storeId: string;
  storeName: string;
  folders: KnowledgeFolderView[];
  task: FolderTask;
  onDone: (outcome: FolderOutcome) => void;
}) {
  const t = useTranslations("Knowledge.folders");
  const showError = useErrorToast();
  const [name, setName] = useState(task.kind === "rename" ? task.folder.name : "");
  const [target, setTarget] = useState<string | null>(
    task.kind === "create"
      ? task.parentId
      : task.kind === "moveFolder"
        ? task.folder.parentId
        : task.kind === "moveDocuments"
          ? task.folderId
          : null,
  );
  const [pending, start] = useTransition();
  const asksName = task.kind === "create" || task.kind === "rename";
  const asksParent = task.kind !== "rename";
  const valid = !asksName || nameValid(name);

  function submit(close: () => void) {
    start(async () => {
      if (task.kind === "create") {
        const result = await createKnowledgeFolderAction({ storeId, parentId: target, name });
        if (isActionFail(result)) return showError(result.error);
        onDone({ kind: "created", folder: result.folder });
      } else if (task.kind === "rename") {
        const result = await renameKnowledgeFolderAction({ storeId, id: task.folder.id, name });
        if (isActionFail(result)) return showError(result.error);
        onDone({ kind: "folders", folders: result.folders });
      } else if (task.kind === "moveFolder") {
        const result = await moveKnowledgeFolderAction({ storeId, id: task.folder.id, parentId: target });
        if (isActionFail(result)) return showError(result.error);
        onDone({ kind: "folders", folders: result.folders });
      } else {
        const result = await moveKnowledgeDocumentsAction({ storeId, fileIds: task.fileIds, folderId: target });
        if (isActionFail(result)) return showError(result.error);
        onDone({ kind: "moved", fileIds: result.fileIds, folderId: result.folderId });
      }
      toast(t("done", { kind: task.kind }), { variant: "success" });
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      icon={ICONS[task.kind]}
      title={t("dialogTitle", {
        kind: task.kind,
        name: task.kind === "rename" || task.kind === "moveFolder" ? task.folder.name : "",
        count: task.kind === "moveDocuments" ? task.fileIds.length : 0,
      })}
      description={t("dialogHint", { kind: task.kind })}
      submitLabel={t("submit", { kind: task.kind })}
      pending={pending}
      isSubmitDisabled={!valid}
      onSubmit={submit}
    >
      {asksParent ? (
        <FolderPicker
          label={task.kind === "create" ? t("parent") : t("target")}
          rootLabel={storeName}
          folders={folders}
          value={target}
          onChange={setTarget}
          excludeId={task.kind === "moveFolder" ? task.folder.id : undefined}
          isDisabled={pending}
        />
      ) : null}
      {asksName ? (
        <TextField
          fullWidth
          isRequired
          autoFocus
          value={name}
          onChange={setName}
          maxLength={MAX_FOLDER_NAME}
          isDisabled={pending}
          isInvalid={name.length > 0 && !valid}
        >
          <Label>{t("name")}</Label>
          <Input placeholder={t("namePlaceholder")} />
          <FieldError>{t("nameInvalid")}</FieldError>
        </TextField>
      ) : null}
    </FormDialog>
  );
}
