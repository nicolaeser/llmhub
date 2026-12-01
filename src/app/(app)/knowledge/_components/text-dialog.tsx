"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import {
  Alert,
  Button,
  Card,
  Description,
  FieldError,
  Input,
  Label,
  Tabs,
  TextArea,
  TextField,
  Toolbar,
  toast,
  type useOverlayState,
} from "@heroui/react";
import {
  Bold,
  Code,
  Heading2,
  Italic,
  Link2,
  List,
  ListOrdered,
  Quote,
  Type,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import FormDialog from "@/components/console/form-dialog";
import { SectionLoading } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import { isActionFail } from "@/lib/http/action-result";
import { MAX_TEXT_CHARS, MAX_TEXT_TITLE } from "@/schemas/rag";
import type { KnowledgeDocumentView, KnowledgeFolderView } from "@/types/knowledge";
import type { VectorStoreView } from "@/types/rag";
import Markdown from "../../logs/_components/markdown";
import { readKnowledgeTextAction, saveKnowledgeTextAction } from "../_action";
import FolderPicker from "./folder-picker";
import { applyMarkdownFormat, MARKDOWN_FORMATS, type MarkdownFormat } from "./markdown-format";

const FORMAT_ICONS: Record<MarkdownFormat, LucideIcon> = {
  heading: Heading2,
  bold: Bold,
  italic: Italic,
  code: Code,
  link: Link2,
  quote: Quote,
  bullets: List,
  numbers: ListOrdered,
};

type Saved = { document: KnowledgeDocumentView; replaced: string | null; store: VectorStoreView };

export default function TextDialog({
  state,
  store,
  folders,
  folderId,
  fileId,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  store: VectorStoreView;
  folders: KnowledgeFolderView[];
  folderId: string | null;
  fileId: string | null;
  onSaved: (saved: Saved) => void;
}) {
  const t = useTranslations("Knowledge.text");
  const tFolders = useTranslations("Knowledge.folders");
  const showError = useErrorToast();
  const [target, setTarget] = useState<string | null>(folderId);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tab, setTab] = useState<"write" | "preview">("write");
  const [loading, setLoading] = useState(Boolean(fileId));
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, start] = useTransition();
  const editor = useRef<HTMLTextAreaElement>(null);
  const mode = fileId ? "edit" : "create";
  const titleValid = title.trim().length > 0;
  const contentValid = content.trim().length > 0 && content.length <= MAX_TEXT_CHARS;

  useEffect(() => {
    if (!fileId) return;
    let active = true;
    readKnowledgeTextAction({ storeId: store.id, fileId }).then((result) => {
      if (!active) return;
      setLoading(false);
      if (isActionFail(result)) {
        setLoadFailed(true);
        return;
      }
      setTitle(result.text.title);
      setContent(result.text.content);
      setTarget(result.text.folderId);
    });
    return () => {
      active = false;
    };
  }, [fileId, store.id]);

  function format(kind: MarkdownFormat) {
    const area = editor.current;
    const start = area?.selectionStart ?? content.length;
    const end = area?.selectionEnd ?? content.length;
    const next = applyMarkdownFormat(content, start, end, kind);
    setContent(next.text);
    requestAnimationFrame(() => {
      editor.current?.focus();
      editor.current?.setSelectionRange(next.start, next.end);
    });
  }

  function save(close: () => void) {
    start(async () => {
      const result = await saveKnowledgeTextAction({
        storeId: store.id,
        folderId: target,
        title,
        content,
        ...(fileId ? { fileId } : {}),
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result);
      toast(t("saved", { mode }), { variant: "success" });
      close();
    });
  }

  return (
    <FormDialog
      state={state}
      size="xl"
      icon={Type}
      title={t("title", { mode })}
      description={t("subtitle")}
      submitLabel={t("submit", { mode })}
      pending={pending}
      isSubmitDisabled={loading || loadFailed || !titleValid || !contentValid}
      onSubmit={save}
    >
      {loading ? (
        <SectionLoading rows={4} />
      ) : loadFailed ? (
        <Alert status="danger">
          <Alert.Content>
            <Alert.Description>{t("loadFailed")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : (
        <>
          <FolderPicker
            label={tFolders("parent")}
            rootLabel={store.name}
            folders={folders}
            value={target}
            onChange={setTarget}
            isDisabled={pending}
          />
          <TextField
            fullWidth
            isRequired
            value={title}
            onChange={setTitle}
            maxLength={MAX_TEXT_TITLE}
            isDisabled={pending}
            isInvalid={title.length > 0 && !titleValid}
          >
            <Label>{t("name")}</Label>
            <Input placeholder={t("namePlaceholder")} />
            <FieldError>{t("nameRequired")}</FieldError>
          </TextField>
          <Card variant="secondary">
            <Card.Content className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Tabs
                  variant="secondary"
                  selectedKey={tab}
                  onSelectionChange={(key) => setTab(key === "preview" ? "preview" : "write")}
                >
                  <Tabs.ListContainer>
                    <Tabs.List aria-label={t("content")}>
                      <Tabs.Tab id="write" className="w-auto whitespace-nowrap">
                        {t("tab", { tab: "write" })}
                        <Tabs.Indicator />
                      </Tabs.Tab>
                      <Tabs.Tab id="preview" className="w-auto whitespace-nowrap">
                        {t("tab", { tab: "preview" })}
                        <Tabs.Indicator />
                      </Tabs.Tab>
                    </Tabs.List>
                  </Tabs.ListContainer>
                </Tabs>
                {tab === "write" ? (
                  <Toolbar aria-label={t("toolbar")} className="flex flex-wrap gap-1">
                    {MARKDOWN_FORMATS.map((kind) => {
                      const Icon = FORMAT_ICONS[kind];
                      return (
                        <Button
                          key={kind}
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          aria-label={t("format", { kind })}
                          isDisabled={pending}
                          onPress={() => format(kind)}
                        >
                          <Icon size={14} aria-hidden />
                        </Button>
                      );
                    })}
                  </Toolbar>
                ) : null}
              </div>
              {tab === "write" ? (
                <TextField
                  fullWidth
                  isRequired
                  value={content}
                  onChange={setContent}
                  maxLength={MAX_TEXT_CHARS}
                  isDisabled={pending}
                  aria-label={t("content")}
                >
                  <TextArea ref={editor} rows={14} placeholder={t("contentPlaceholder")} className="font-mono" />
                  <Description>{t("contentHint")}</Description>
                </TextField>
              ) : content.trim() ? (
                <div className="max-h-96 overflow-y-auto">
                  <Markdown text={content} />
                </div>
              ) : (
                <p className="py-6 text-center text-sm text-muted">{t("previewEmpty")}</p>
              )}
            </Card.Content>
          </Card>
        </>
      )}
    </FormDialog>
  );
}
